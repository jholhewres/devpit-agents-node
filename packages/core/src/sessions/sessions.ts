import { randomBytes } from "node:crypto";
import { constants, existsSync, type FSWatcher, watch as watchFolder } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  type AskAction,
  type AskRequest,
  type AssistantLevel,
  DEFAULT_PROFILE,
  DELIVER_NOW,
  DEVPIT_MCP_NAME,
  KEEP_UNTIL,
  type PermissionLevel,
  PROTOCOL_MAJOR,
  permissionLevel,
  type SessionAnswer,
  type SessionAsk,
  type SessionDeliverNow,
  type SessionEnded,
  type SessionForm,
  type SessionFormAnswer,
  type SessionSend,
  type SessionStart,
  type SessionState,
  type SessionStateKind,
  type SessionStop,
  sessionInterrupted,
  sessionStart as sessionStartSchema,
} from "@devpit/protocol";
import { z } from "zod";
import { canonical, tryCanonical, within } from "../allowlist.ts";
import { FILE_TOOLS, type TouchedFiles } from "../chat-files.ts";
import { headlessEnv } from "../claude/args.ts";
import { programIn, setByCommand } from "../claude/commands.ts";
import { claudeConfigDir, underConfigDir } from "../claude/config-dir.ts";
import { withoutMentions } from "../claude/mentions.ts";
import { claudeMissing } from "../claude/missing.ts";
import { type ClaudeProfiles, loginFor } from "../claude/profiles.ts";
import {
  accountNotice,
  type HeldAccount,
  holdAccount,
  ProjectAccountConflict,
  type ProjectAccounts,
  repositoryRoots,
} from "../claude/project-account.ts";
import { type CliServers, ownServers } from "../claude/servers.ts";
import type { ToolRefresh } from "../claude/tool-refresh.ts";
import {
  answeredNotice,
  bringsServers,
  type FolderTrust,
  NO_SERVERS_NOTICE,
  TrustChanged,
  untrustedNotice,
} from "../claude/trust.ts";
import { WITH_HOOKS } from "../claude/with-hooks.ts";
import { type Alarm, atMost, Clock } from "../clock.ts";
import { ProfileUnavailable } from "../engine.ts";
import { childEnv } from "../env.ts";
import { exec as defaultExec, type Exec, shellQuote } from "../exec.ts";
import { readJson, removeTree, writePrivateFile } from "../files.ts";
import { gitBash, guarded, shellEnv } from "../git-bash.ts";
import { gitAway, gitAwayInside } from "../git-places.ts";
import { type LogFields, type Logger, silentLogger } from "../logger.ts";
import { type Mask, masking, secretsIn } from "../mask.ts";
import type { McpCommands } from "../mcp/commands.ts";
import { McpConfigError } from "../mcp/config.ts";
import { markData } from "../mcp/data.ts";
import { prepareMcp } from "../mcp/launch.ts";
import type { McpReads } from "../mcp/reads.ts";
import {
  errorOutcome,
  type HookEvent,
  type McpServer,
  type ProcessIdentity,
  type ToolOutcome,
  textOutcome,
} from "../mcp/server.ts";
import { type CloudMemory, Readings } from "../memory/cloud.ts";
import type { DevpitNode } from "../node.ts";
import { type People, PeopleError, type PersonWork } from "../people/people.ts";
import { nameOf, type Root } from "../processes.ts";
import type { Ask, Waiting } from "../queue.ts";
import { inScope, outsideScope, scopeWithLink, unaskedFolders } from "../scope.ts";
import type { SecretStore } from "../secrets.ts";
import { namesOf, Supervisor, type Work } from "../supervisor.ts";
import { slashed, windows } from "../windows/path.ts";
import { isWorktreeOf } from "../worktree.ts";
import {
  bothReads,
  changedShape,
  type OpenAsk,
  PermissionRequests,
  questionOf,
  type ToolRequest,
  tellQuestion,
  type Unread,
  unboundReading,
  type Withheld,
} from "./action.ts";
import { type AskOption, menuOn, outOfView, parseAsk } from "./ask.ts";
import {
  briefPrompt,
  briefText,
  type LaterWord,
  learnBrief,
  sessionSystemPrompt,
  withLater,
} from "./briefs.ts";
import { callOf, checkoutOf } from "./call.ts";
import { SessionChannel } from "./channel.ts";
import {
  type Closed,
  type CloseOptions,
  closeSurely,
  foldOf,
  inputAtRest,
  inputShows,
  inputText,
  keepRoot,
  leftBy,
  mayFold,
  paneRoot,
  RECORD,
  SESSION_DIR,
  worksBehind,
} from "./close.ts";
import { type ClosedSessions, conversationIn, type SessionLogin, sessionLogin } from "./closed.ts";
import { type FormRequest, formKey, formOf, parseForm, showsForm } from "./form.ts";
import { ConfigNotRead, quietGit } from "./git-programs.ts";
import { DENIED_TOOLS, FOLDERS, GUARDED, guard, summary } from "./guard.ts";
import {
  type HeldScreen,
  heldScreen,
  holdScreen,
  knownScreen,
  noSignal,
  sayScreen,
  TRUST_PROMPT,
  usualTheme,
  withoutAccount,
} from "./held-screen.ts";
import type { Typed } from "./keys.ts";
import { switched } from "./levels.ts";
import { inToolName, serversOf } from "./mcp-reads.ts";
import { type Pane, PaneSilent, type Panes } from "./panes.ts";
import {
  above,
  CLI_MODE,
  PermissionError,
  type PermissionPolicy,
  permissionModes,
  wholeLevel,
} from "./permissions.ts";
import { secretName } from "./secret-names.ts";
import { type SourceChoice, settingSources, sourceChoice } from "./sources.ts";
import { cliTempOf, tempOf } from "./temp.ts";
import { stripControl, typedText } from "./text.ts";
import { interruptedAt, interruptedSince, lastReplies, wasPrompted } from "./transcript.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Whether a name in the sessions' folder may be a session's: programs can put others there. */
export const isSessionId = (name: string): boolean => ID.test(name);
/** Why a call was refused when the node's own check of it could not run. */
const UNCHECKED =
  "devpit Agents could not check this action, so it did not run. Try it again. If it goes on, restart devpit Agents on this computer, or update it.";
/** A terminal shows the first line a hook says: the reason goes before the error itself. */
const orRefused = (command: string): string =>
  `{ said=$({ cd / && (${command}); } 2>&1 >&3 3>&-); } 3>&1 || { printf '%s\\n' ${shellQuote(UNCHECKED)} "$said" >&2; exit 2; }`;
const TAIL_LINES = 60;
const TAIL_CHARS = 16_000;
/** The two options of the folder trust menu, alone on their lines, and the one selected. */
const TRUST_YES = /^\s*(\u276f)?\s*(?:\d\.\s*)?Yes, I trust this (?:folder|repository)\s*$/;
const TRUST_NO = /^\s*(\u276f)?\s*(?:\d\.\s*)?No, exit\s*$/;
/** The key that brings the folder trust menu to its Yes, or confirms it there; undefined for any other screen. */
function trustKey(screen: string[]): "Enter" | "Up" | "Down" | undefined {
  if (!TRUST_PROMPT.test(screen.join("\n"))) return undefined;
  const yes = screen.findLastIndex((line) => TRUST_YES.test(line));
  const no = screen.findLastIndex((line) => TRUST_NO.test(line));
  if (yes < 0 || no < 0) return undefined;
  const on = (at: number, option: RegExp) => option.exec(screen[at] ?? "")?.[1] !== undefined;
  if (on(yes, TRUST_YES) === on(no, TRUST_NO)) return undefined;
  if (on(yes, TRUST_YES)) return "Enter";
  return yes > no ? "Down" : "Up";
}
/** The last hook the CLI ran while no node took it, in the session's folder. */
const MISSED = "hook-missed.json";
/** How long the CLI gets to draw its input once a startup menu is gone. */
const INPUT_MS = 10_000;
/** How long a session waits to start for which of its CLI's servers are known to it. */
const READERS_MS = 15_000;
/** How long a screen that waits for a person stands still before it is told. */
const SCREEN_MS = 3000;
/** How long the CLI may take to say it took a message, and to say or draw anything while it works. */
const TAKEN_MS = 30_000;
const QUIET_MS = 5 * 60_000;
/** How long the CLI may take to run its first hook, its input drawn or not, in times the brief's own wait. */
const HOOK_WAITS = { drawn: 2, undrawn: 9 };
const MINUTE_MS = 60_000;
/** In a session's folder while it waits for a place to start. */
const WAITS = "waits";
/** The one part of a person's session folder that its processes may write. */
const MISSED_DIR = "missed";
/** Names the login of a team's computer, which is none of the operator's profiles. */
const TEAM_LOGIN = "team";
/** The folders its guard reads without asking, in its own folder. */
/** In a session's folder while something waits to be told before its next tool call. */
const NOW = "now";
/** Calls that come this soon after one was held back were made with it, before anything was read. */
const SAME_CALLS_MS = 1500;
/** How long a starting node waits for the sessions it closes; the rest go on behind it. */
const RESTORE_MS = 10_000;
/** How often a screen that matters is read; the sweep of all sessions comes every fifth time. */
const GLANCE_MS = 1000;
/** A prompt is on the screen this long before a tap or a key from the web can be meant for it. */
const UNREAD_MS = 700;
/** A prompt that waits is read this closely at first, then only when its screen changes. */
const WAITING_MS = MINUTE_MS;
/** A working session is read this often even if its screen never stands still. */
const READ_ANYWAY_MS = 30_000;
/** Minutes a session may sit idle at its prompt when the cloud names no limit. */
const IDLE_MINUTES = 30;
/** Minutes a session kept open may sit idle before it closes anyway, unless its limit is longer. */
const KEPT_OPEN_MINUTES = 4 * 60;
/** A session the cloud no longer needs stays open this long after the operator last typed in it. */
const JUST_TYPED_MS = 2 * MINUTE_MS;
/** How long a text the node before this one was typing gets to show where it is. */
const FIND_MS = 3000;
/** Messages held for a session that is not idle; past it a send is refused. */
const MAX_QUEUE = 32;
/** One call the guard holds back is logged this often, and so many kinds of them in that time. */
const BARRED_MS = MINUTE_MS;
const MAX_BARRED = 32;
/** Ids of typed messages a session remembers; the cloud sends again only the last ones. */
const MAX_TAKEN = 200;
/** Messages left to somebody who typed over them that a session remembers. */
const MAX_LEFT = 20;
/** Characters of them held for one that waits to start: a hundred of those may wait. */
const MAX_HELD = 64_000;
/** Whose a session is in the queue, as the cloud says. */
const classOf = (start: SessionStart) => start.priority ?? "agent";
/**
 * Claude Code suggests a next prompt as grey text in an empty input, and an
 * Enter there sends it: in a session anyone drives from afar, a suggestion such
 * as "push the branch" is one stray Enter from running. Off in every session the
 * node launches: the variable outranks the setting (code.claude.com/docs/en/env-vars),
 * and the node's settings, which outrank the operator's, set both.
 */
const NO_SUGGESTION = { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" } as const;

/**
 * Past an age and a size, Claude Code asks at `--resume` whether to go on from
 * a summary instead, in a menu the message that opened the session would wait
 * behind. The session goes on whole, as it would had it stayed open. Not
 * documented; without effect, the menu shows and the session reports `waiting`.
 */
const RESUME_WHOLE = {
  CLAUDE_CODE_RESUME_THRESHOLD_MINUTES: "52560000",
  CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: "1000000000",
} as const;

/** The level an open prompt's `yes_auto` puts its session at, when it has one. */
function grantsOf(options: AskOption[]): { grants?: NonNullable<SessionAsk["grants"]> } {
  const grants = options.find((o) => o.choice === "yes_auto")?.grants;
  return grants === "default" || grants === "auto" ? { grants } : {};
}

/** A PermissionRequest hook's body as the hook client sent it, if whole. */
function requestOf(body: Record<string, unknown>): ToolRequest | undefined {
  const { tool_name: tool, cwd, tool_input: input } = body;
  if (typeof tool !== "string" || typeof cwd !== "string" || !isAbsolute(cwd)) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const fields = Object.entries(input).filter(
    (e): e is [string, string] => typeof e[1] === "string",
  );
  const { shown } = body;
  const whole = shown && typeof shown === "object" && !Array.isArray(shown);
  return {
    tool,
    cwd,
    input: Object.fromEntries(fields),
    shown: {
      input: whole ? (shown as Record<string, unknown>) : undefined,
      cut: body.shown_cut === true,
    },
  };
}
/** The most the wire takes of what a prompt's screen shows. */
const SHOWN_MAX = 4000;
/** What Claude Code notifies of a prompt it already drew: less than its question says. */
const NOTICE = /^Claude (?:Code )?needs your (?:permission|approval|attention)\b/i;
/** A text for a session, the node's from when it is on disk until it is typed. */
type Message = {
  /** The cloud's id for it: none for a brief. */
  id?: string | undefined;
  text: string;
  /** When it began to be handed to tmux: from then on it may be in the CLI's input. */
  begun?: number | undefined;
  /** How the CLI's input showed it once pasted, when it folded it. */
  fold?: string | undefined;
  /** It could not be kept on disk, and the cloud was told so. */
  refused?: boolean;
  /** Told before the next tool call of a running turn, and confirmed only then. */
  now?: boolean | undefined;
  /** Typed a second time, as the first one was lost: never a third. */
  again?: boolean | undefined;
};
const savedMessage = z.object({
  id: z.string().optional(),
  text: z.string(),
  begun: z.number().optional(),
  fold: z.string().max(100).optional(),
  /** Typed as soon as the CLI can take it, not at its next prompt. */
  first: z.boolean().optional(),
  now: z.boolean().optional(),
  again: z.boolean().optional(),
});
/** One that went into the input and that the node did not send: somebody's to send, or to clear. */
const leftMessage = z.object({
  /** None for a brief, which the cloud would not send again. */
  id: z.string().optional(),
  text: z.string(),
  /** When it went in. */
  at: z.number(),
  /** What the input showed then, and the conversation it was in. */
  shown: z.string().optional(),
  transcript: z.string().optional(),
  /** They cleared it: it is typed when the cloud sends it again. */
  cleared: z.boolean().optional(),
});
type Left = z.infer<typeof leftMessage>;
const savedState = z.object({
  state: z.enum(["starting", "busy", "idle", "waiting", "error"]),
  question: z.string().max(4000).optional(),
  briefed: z.boolean().optional(),
  hooked: z.boolean().optional(),
  screen: heldScreen.optional().catch(undefined),
  /** Written by older nodes, which kept no messages. */
  unsent: z.boolean().optional(),
  background: z.number().int().min(0).optional(),
  interrupted: sessionInterrupted.optional(),
  // One that cannot be read loses nothing else of the session.
  compacted: z.object({ at: z.iso.datetime() }).optional().catch(undefined),
  messages: z.array(savedMessage).optional(),
  taken: z.array(z.string()).optional(),
  left: z.array(leftMessage).optional().catch(undefined),
});
type Saved = z.infer<typeof savedState>;
/** The session's state as the hook it last fired says, for one the node did not see. */
const HOOK_STATE: Record<string, SessionStateKind> = {
  Stop: "idle",
  StopFailure: "idle",
  Notification: "waiting",
  UserPromptSubmit: "busy",
};

type EndReason = SessionEnded["reason"];
type Interrupted = z.infer<typeof sessionInterrupted>;
type Compacted = NonNullable<SessionState["compacted"]>;
type Ending = {
  exitCode?: number | undefined;
  /** The node no longer allows it, so nothing it started stays. */
  revoked?: boolean;
};

/** A closed session the node cannot open again with its conversation. */
/** The JSON of a file that a person's processes may have put there: no link or pipe is opened. */
async function readOwn(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const is = await file.stat();
    return is.isFile() && is.size <= 64_000 ? JSON.parse(await file.readFile("utf8")) : undefined;
  } finally {
    await file.close();
  }
}

class ConversationMissing extends Error {
  readonly code = "conversation_missing";
  constructor() {
    super("This node no longer has that session's conversation.");
  }
}

const meta = z.object({
  start: z.unknown(),
  token: z.string(),
  brief: z.string(),
  later: z
    .array(
      z.object({
        id: z.string().optional(),
        at: z.string(),
        kind: z.enum(["operator", "agent"]),
        from: z
          .object({ kind: z.string(), id: z.string().optional(), name: z.string().optional() })
          .optional(),
        text: z.string(),
      }),
    )
    .optional(),
  transcript: z.string().optional(),
  /** The private socket its MCP proxy and hooks reach the node through. */
  channel: z.string().optional(),
  /** The permission level it runs at. */
  level: permissionLevel.optional(),
  login: sessionLogin.optional(),
  account: z.object({ unheld: z.array(z.string()), alone: z.boolean() }).optional(),
  untrusted: z.object({ tell: z.boolean(), noServers: z.boolean() }).optional(),
  trustAnswered: z.string().optional(),
  noServers: z.boolean().optional(),
  /** The settings it was opened with, and the servers that may pass for the person's own. */
  sources: sourceChoice.optional().catch(undefined),
  brought: z.array(z.string()).optional().catch(undefined),
  /** The known servers it was opened with. */
  readers: z.array(z.string()).optional().catch(undefined),
  /** The account that opened it. */
  accountId: z.string().optional(),
});

type Live = {
  /** The known servers found to be themselves, when its agent asks before it writes. */
  readers?: string[];
  /** Those it was opened with: after a restart none is added to them. */
  opened?: string[];
  sources?: SourceChoice;
  brought?: string[];
  /** The Claude Code profile it runs with, when the cloud asked for one. */
  login?: SessionLogin | undefined;
  /** The permission level it runs at, once resolved. */
  level?: PermissionLevel;
  /** Undoes what launching it prepared (config, start folder); absent on a restored session. */
  dispose?: () => Promise<void>;
  /** How it is held to the operator's account; nothing when it loads no project's settings. */
  account?: HeldAccount | undefined;
  /** Nobody trusts its folder, so nothing of the project's is loaded. */
  untrusted?: { tell: boolean; noServers: boolean } | undefined;
  /** Only the operator's settings are loaded, so no MCP server of the CLI's own is: a project's would be offered. */
  noServers?: boolean;
  /** Claude Code asks its operator whether the folder is trusted: until then nothing of it is loaded. */
  asks?: boolean;
  /** The trust menu shows, and it is the operator's to answer. */
  trustLeft?: boolean;
  /** It is written down that the node answers it, for this folder or its repository. */
  trustNoted?: string;
  /** What Claude Code may take as trusted since the node answered it. */
  trustAnswered?: string;
  /** What its operator was last told of its project's settings. */
  accountTold?: string;
  start: SessionStart;
  name: string;
  token: string;
  brief: string;
  /** What the operator and its agent wrote to it since, which the brief may contradict. */
  later?: LaterWord[] | undefined;
  state: SessionStateKind;
  /** What it waits on, as last reported. */
  question?: string;
  /** When it came into its state. */
  since: number;
  /** Tasks and timers the CLI runs in the background, as its last turn ended. */
  background: number;
  /** When the operator last did anything in its live terminal, and last sent what may act on a prompt. */
  typedAt?: number;
  keyAt?: number;
  /** When the CLI last reported a call it asks about: its prompt comes up with it. */
  promptAt?: number;
  /** The node is moving the selection of a prompt that was answered; then, when it was done. */
  answering?: boolean;
  answeredAt?: number;
  /** Past its idle limit but in use: when to look again. */
  lookAgainAt?: number;
  /** Its place among what the node runs; none while it waits for one. */
  work?: Work;
  /** Why it waits to start, and how many started before it would. */
  queued?: Waiting | undefined;
  /** The first process of its pane. */
  root?: Root;
  /** When its screen was last read for a prompt, and until when it is read closely. */
  readAt?: number;
  /** When it was last given a prompt: an interruption from before it is an older turn's. */
  promptedAt?: number;
  /** Whether the CLI said it took the last one typed; not known of one typed under another node. */
  submitted?: boolean;
  /** That text as it was typed, until its Enter was sent a second time. */
  typed?: { text: string; fold?: string | undefined } | undefined;
  /** When the web last pressed what may stop a turn: Esc, Ctrl-C, or anything at a prompt. */
  pressedAt?: number;
  /** The last key was the node's, for the agent the session belongs to. */
  cutByAgent?: boolean;
  /** When a prompt was last answered No from the web, and by whom. */
  refused?: { at: number; by: "operator" | "agent" };
  /** Why its last turn stopped before its end, until the next one starts. */
  interrupted?: Interrupted | undefined;
  /** When its conversation was last compacted. */
  compacted?: Compacted | undefined;
  /** When the CLI took a stopped prompt back into its input, where the next one would go. */
  takenBack?: number | undefined;
  /** The stillness of its screen that was last looked at for a turn that is over. */
  stillAt?: string | undefined;
  attendUntil?: number;
  briefed: boolean;
  queue: Message[];
  /** Those being typed. */
  going: Message[];
  /** The ids of those typed, the oldest first. */
  taken: string[];
  left?: Left[] | undefined;
  /** The input holds words that are somebody's to send, or to clear. */
  held?: boolean;
  /** Its CLI was seen to draw its input in a box. */
  boxed?: boolean;
  /** A prompt went in: from then on what its input holds is somebody's. */
  entered?: boolean;
  /** The last one the cloud was told is taken. */
  newest?: string | undefined;
  /** When a tool call of its was last held back for something it was told. */
  toldAt?: number;
  transcript?: string;
  ending: boolean;
  stopRequested: boolean;
  startedAt: number;
  /** The tmux session exists. */
  ready: boolean;
  /** Typing into the pane, one text at a time. */
  typing: Promise<void>;
  /** Text is being typed, its Enter not out yet: a node that dies then leaves it at the prompt. */
  unsent?: boolean;
  /** What could not be typed, as tmux did not answer or a prompt was on screen: typed once it can. */
  untyped: Message[];
  /** It was logged that one of them waits for a prompt. */
  heldSaid?: boolean;
  /** Writes of its state file, one at a time. */
  saving: Promise<void>;
  /** Whether the last of them worked. */
  kept?: Promise<boolean>;
  /** It waits only for its state file to be writable again. */
  unkept?: boolean;
  /** States reported since this node tracked it. */
  reported?: number;
  /** The permission prompt it waits on, as read from its screen; answered from the web by its id. */
  ask?: OpenAsk & {
    id: string;
    options: AskOption[];
    call?: AskRequest | undefined;
    withheld?: Withheld | undefined;
    /** Why no call is told with it. */
    unread?: Unread | undefined;
    /** It fits more than one call that waits. */
    unclear?: boolean;
    /** Since when what it tells is what it tells now. */
    toldAt: number;
    /** It did not close at an answer before: that key may still be on its way to it. */
    unclosed?: boolean;
  };
  /** Forms the CLI reported and nobody answered yet, the newest last. */
  forms?: FormRequest[] | undefined;
  /** The one of them on its screen; answered from the web by its id. */
  form?: { id: string; request: FormRequest } | undefined;
  /** Reads in a row that did not find it. */
  formMissed?: number;
  /** The node is pressing its keys. */
  filling?: boolean;
  /** Permission requests the CLI reported, and which dialog each may be. */
  requests: PermissionRequests;
  /** When the log last told that a prompt was drawn otherwise by itself. */
  redrawnAt?: number;
  /** When the open dialog was last seen on screen. */
  askSeenAt?: number;
  /** What its guard held back of late, by tool and rule: when it was logged, and how often since. */
  barred?: Map<string, { at: number; more: number }>;
  /** The prompt last answered, so the moment it takes to close is not read as a new one. */
  answered?: { ask: OpenAsk; at: number };
  /** The prompt Enter was last pressed on with no sign that it closed, and the last request reported by then. */
  pressed?: { ask: NonNullable<Live["ask"]>; last: number } | undefined;
  /** Reads in a row that found no dialog while `ask` was open: one miss may be a redraw. */
  askMissed?: number;
  /** When a startup menu other than the trust menu was first seen. */
  menuSince?: number;
  /** The screen of the CLI's own that waits for a person, once it stood still. */
  screen?: HeldScreen | undefined;
  /** The last message this node sent whole, until the CLI says it took one. */
  last?: Message | undefined;
  /** When a hook of its own last reached the node. */
  heardAt?: number;
  /** The node looks at what it shows as it starts: no other look begins. */
  looked?: boolean;
  /** The one that shows now, told or not. */
  shows?: HeldScreen | undefined;
  /** The choice of colors the node answered: once, as a second Enter would be for what comes next. */
  themed?: string;
  /** When a startup menu was last seen. */
  menuAt?: number;
  /** One of its hooks reached the node: the CLI runs them, the guard among them. */
  hooked?: boolean;
  /** Since when it waits for one to take its brief, and since when its CLI shows its input. */
  awaited?: { since: number; input?: number } | undefined;
};

/** The servers the cloud names for a session, as their tools' names have them, but for its connections. */
const broughtTo = ({ mcp, connections = [] }: SessionStart): string[] =>
  mcp.servers
    .map(({ name }) => inToolName(name))
    .filter((name) => !connections.some((c) => c.name === name));

/** What git is given in a session of a folder nobody trusts; throws when none may open there. */
export async function quietIn(folder: string, env: Record<string, string>) {
  const { root } = await repositoryRoots(folder);
  const inside = await gitAwayInside(root);
  if (typeof inside === "object") throw new GitAway(inside.away);
  return quietGit(root, env, inside === "unknown");
}

/** The folder a session was let open is another one by the time it opens, or may not be opened now. */
class FolderChanged extends Error {
  constructor(
    readonly code = "folder_changed",
    reason = "This folder became another one while the session was opening. Open it again.",
  ) {
    super(reason);
  }
}

/** A session is not opened in a folder whose repository leads away. */
class GitAway extends Error {
  readonly code = "folder_not_allowed";
  readonly reason: string;
  constructor(file: string) {
    const reason = `The folder's git files name a place that is not on a drive of this computer, or that the node cannot tell, so no session opens in it. Look at ${stripControl(file).slice(0, 500)}`;
    super(reason);
    this.reason = reason;
  }
}

export type SessionsOptions = {
  node: DevpitNode;
  mcp: McpServer;
  /** The memory the cloud keeps, told what a session's conversation read. */
  cloudMemory?: Pick<CloudMemory, "marking">;
  /** Told each file a session read or wrote, the only ones the chat may show. */
  touched?: TouchedFiles;
  /** The terminals they run in. */
  tmux: Panes;
  secrets: SecretStore;
  /** The operator's MCP allowances (stdio commands, http origins); without it, those servers are refused. */
  commands?: McpCommands;
  /** What the CLI has of its own; without it, a process with any of those switched off loads none. */
  cliServers?: Pick<CliServers, "known"> & Partial<Pick<CliServers, "readers">>;
  sessionsDir: string;
  /** The profiles the cloud may name for a session; without it, one that names any is refused. */
  profiles?: Pick<ClaudeProfiles, "choose">;
  /** Has a conversation opened again use the devpit tools as they are now. */
  toolRefresh?: ToolRefresh;
  /** What opening a closed session again needs; without it, none can be. */
  closed?: ClosedSessions;
  accountId: string;
  nodeId: string;
  claudeBin: () => string | undefined;
  /** How a session's hooks call the node: argv of `devpit-node hook`. */
  hookCommand: string[];
  /** The tools of other MCP servers the operator let run unasked; without it, none. */
  mcpReads?: Pick<McpReads, "path" | "noteAsked">;
  /** The node's stdio MCP proxy (`devpit-node mcp-proxy`), the session's way to the devpit MCP. */
  proxyCommand: string[];
  logger?: Logger;
  env?: Record<string, string | undefined>;
  /** What the node runs and how much of it; its own when not given. */
  supervisor?: Supervisor;
  clock?: Clock;
  /** The cloud revoked this pairing: what the node before this one left ends, as a stop ends it. */
  revoked?: boolean;
  /** Keeps the people of a team apart; without it, a session for one is refused. */
  people?: People;
  /** Told of the folder of each session that starts. */
  onFolder?: (folder: string) => void;
  /** How often a screen that matters is read (tests). */
  pollMs?: number;
  /** How long a minute of a limit lasts, and how long a closing CLI gets per step (tests). */
  minuteMs?: number;
  closeMs?: number;
  /** Minutes a session kept open may sit idle (tests); KEPT_OPEN_MINUTES when absent. */
  keptOpenMinutes?: number;
  /** Paste the brief this long after start when no SessionStart hook came. */
  briefFallbackMs?: number;
  /** How long a CLI may say nothing before the person is told: to a message, and as it works. */
  answerMs?: number;
  quietMs?: number;
  /** The operator's permission levels: a session's default and the ceiling the cloud may ask up to. */
  permissions: PermissionPolicy;
  /** The operator's consent to the Assistant answering prompts for them; without it, never. */
  assistantAnswers?: { level(): Promise<AssistantLevel> };
  /** Which of the CLI's own settings sessions load; without it, only the operator's (`user`). */
  sources?: { get(): Promise<SourceChoice> };
  /** The projects whose own account and address the operator accepted; without it, none. */
  projectAccounts?: Pick<ProjectAccounts, "has">;
  /** Whose own settings and hooks run, beside the listed folders'; without it, no other's. */
  trust?: Pick<FolderTrust, "has" | "given" | "answering" | "asks">;
  /** Runs `claude --help` for the permission modes the CLI offers. */
  exec?: Exec;
  /** Where Claude Code keeps transcripts (its config dir's projects); paths outside it are ignored. */
  transcriptsRoot?: string;
};

/** How long after its dialog a request's report may come. */
const REPORT_MS = 2000;
/** How long an answer waits for its dialog to be told apart, and then to take the keys. */
const ANSWER_MS = 15_000;
/** How long a prompt may take to close once Enter was pressed; past it, the key was lost or is late. */
const CLOSE_MS = 3000;

/** At a level its guard holds, and no hook said yet that the CLI runs them. */
const unguarded = (s: Live) => !s.hooked && GUARDED.includes(s.level ?? "default");

const folderOf = (s: Live) => tryCanonical(s.start.folder) ?? s.start.folder;

/**
 * Claude Code starts the node's proxy in the repository; it runs from `/`
 * instead. On Windows it starts there, with no shell between them: the
 * compiled node loads nothing of the folder it is in (`build.ts`).
 */
function fromRoot(command: string[]): { command: string; args: string[] } {
  const [program = "", ...args] = command;
  return windows
    ? { command: program, args }
    : { command: "/bin/sh", args: ["-c", 'cd / && exec "$0" "$@"', ...command] };
}

const halfTyped = (what: string) =>
  `${what} while a message was typed into this session. It may be at its prompt, not sent: look at its terminal.`;

const TYPED_OVER = halfTyped("Somebody typed");
const DRAFT =
  "There is text in the session's input, so the next message waits. Send or clear it in its terminal.";
const TOLD_NOW =
  "This call did not run: the text below was written to you while you worked. Read it first. It holds over your brief and over what you were doing. If it changes this work, change it now; if it is about something else, finish what you are doing and then see to it. Make this call again only if it still fits.";
const CALL_HELD =
  "This call did not run: you were just told something, in the answer to the call made with this one. Read that first, and make this call again only if it still fits.";
/** How long a CLI may take to write down the reply it is stopped in; it took 200 ms. */
const KEEP_REPLY_MS = 2000;
/** Past this, an Esc that stopped nothing is pressed once more. */
const ESC_AGAIN_MS = 400;
const NOT_SENT =
  "A message was typed into this session and did not go in. It may be at its prompt: look at its terminal.";
const NOT_KEPT =
  "This computer could not write a message down, so it was not typed. Its disk may be full.";
const INPUT_HELD =
  "The message that was stopped is still in the session's input, so the next one waits. Send or clear it in its terminal.";

/** Who stopped a turn at `at`, as far as the node can tell; `local` is the last key at the computer. */
function stoppedBy(s: Live, at: number, local: number): Interrupted {
  // The CLI writes the moment down as it stops; tmux tells its own to the second.
  const near = (key = 0) => key > at - 3000 && key < at + 1000;
  const when = { at: new Date(at).toISOString() };
  if (s.refused && near(s.refused.at))
    return s.refused.by === "agent"
      ? { ...when, by: "agent", code: "refused" }
      : { ...when, by: "operator", via: "web", code: "refused" };
  if (near(s.pressedAt) && s.cutByAgent) return { ...when, by: "agent", code: "key" };
  if (near(s.pressedAt)) return { ...when, by: "operator", via: "web", code: "key" };
  if (near(local)) return { ...when, by: "operator", via: "computer", code: "key" };
  return { ...when, by: "unknown", code: "unknown" };
}

/** The CLI ended a turn by itself: its usage limit, or its API did not answer. */
const failedAt = (at: number, failed: unknown): Interrupted => ({
  at: new Date(at).toISOString(),
  by: "cli",
  code: failed === "usage_limit" ? "usage_limit" : "api_error",
});

/** The profile goes with project memory: only to a session the node bound to its project. */
function boundToProject(start: SessionStart, identity: ProcessIdentity): boolean {
  return identity.projectId !== undefined && identity.projectId === start.project?.id;
}

/**
 * A start in a git worktree of a repository in its scope, with that folder in the scope too: it
 * holds the same project. Any other start as it came, for `admissible` to judge.
 */
function inWorktree(start: SessionStart): SessionStart {
  const { scope, worktreeOf: main } = start;
  // A scope takes no more folders than the protocol says, as its start is kept and read again.
  if (!main || scope?.kind !== "folders" || scope.folders.length >= 64) return start;
  const folder = tryCanonical(start.folder);
  if (!folder || !inScope(scope, main) || !isWorktreeOf(folder, main)) return start;
  return { ...start, scope: { ...scope, folders: [...scope.folders, folder] } };
}

/** Technical agents' tmux sessions (N3.2–N3.6): start, brief, hooks, stop, end. */
export class Sessions {
  private live = new Map<string, Live>();
  private readonly readings = new Readings();
  private readonly log: Logger;
  private readonly clock: Clock;
  private readonly supervisor: Supervisor;
  /** What looks after the sessions, while there are any. */
  private alarms: Alarm[] = [];
  private glancing: Alarm | undefined;
  private hint: Alarm | undefined;
  private endings: FSWatcher | undefined;
  /** Where each pane's shell leaves its CLI's exit code; not a session id, as those have no dot. */
  private readonly endedDir: string;

  private unwatchFolders: (() => void) | undefined;
  private detached = false;
  /** Sessions a starting node closes, which it never had as its own. */
  private readonly leaving = new Set<string>();
  /** Sessions of the node before this one, until each is taken back or being ended. */
  private readonly unsettled = new Set<string>();
  /** The conversations of sessions that are neither live nor kept as closed yet. */
  private readonly held = new Map<string, string>();
  /** Sessions being started: one ended meanwhile undoes what it made. */
  private readonly starts = new Map<Promise<void>, string | undefined>();
  /** Those who left the team: none of their sessions goes on. */
  private readonly left = new Set<string>();
  /** The socket people's sessions reach the node by: in a folder that holds nothing else. */
  private readonly peopleChannel: SessionChannel | undefined;
  /** Nothing is taken back any more: what is found of the node before this one ends. */
  private revoked: boolean;
  /** Everything ends here: a session that would start now does not. */
  private over = false;
  /** Sessions being closed, which takes the CLI some seconds. */
  private readonly closing = new Set<Promise<void>>();
  /** The secrets a session's text may hold: the node's own, as last read, and its environment's. */
  private ownSecrets: string[] = [];
  private readonly envSecrets: string[];
  private modes?: { bin: string; modes: Promise<string[]> };
  /** The ceiling last read, so a change made while the node runs is logged. */
  private ceilingSeen?: PermissionLevel;
  /** The devpit MCP and hooks for sessions, on a private socket. */
  readonly channel: SessionChannel;

  constructor(private readonly options: SessionsOptions) {
    // Not a session id (those have no dot), so restore never takes it for one.
    this.channel = new SessionChannel(join(options.sessionsDir, ".node.sock"), options.mcp);
    this.peopleChannel =
      options.people && new SessionChannel(options.people.channelPath, options.mcp);
    this.log = options.logger ?? silentLogger;
    this.revoked = options.revoked === true;
    this.envSecrets = secretsIn(options.env ?? process.env);
    const { node, mcp } = options;
    // What a session's conversation read, as its file tells: never what the model says of it.
    options.cloudMemory?.marking(async (identity) => {
      const s = identity.sessionId ? this.live.get(identity.sessionId) : undefined;
      if (identity.category !== "session" || !s) return undefined;
      const outside = s.transcript ? await this.readings.outside(s.transcript) : undefined;
      return {
        ...(outside === false ? { outside } : {}),
        project: identity.projectId !== undefined,
      };
    });
    this.clock = options.clock ?? new Clock();
    this.supervisor =
      options.supervisor ?? new Supervisor({ limit: () => node.settings.limits.maxSessions });
    this.endedDir = join(options.sessionsDir, ".ended");
    // Every change, not only `removed`: an in-process edit has already updated the list.
    this.unwatchFolders = node.onAllowListChange(() => {
      this.endDisallowed().catch(() => {});
    });
    // The cloud may have missed some while the node was away, or have started anew.
    node.onWelcome(() => {
      if (this.detached) return;
      // Each with the last message it took: its word may have been lost with the link.
      for (const s of this.live.values())
        if (!s.ending && (s.reported || s.queued)) {
          this.report(s, s.newest);
          for (const left of s.left ?? []) this.refuseLeft(s.start.sessionId, left);
        }
    });
    node.on("session.start", (m) => {
      const run = this.start(m).finally(() => this.starts.delete(run));
      this.starts.set(run, m.personId);
      return run;
    });
    node.on("session.stop", (m) => this.stop(m.sessionId, m.reason));
    node.on("session.send", (m) => this.send(m));
    node.announce("session.send.once");
    node.announce("session.send.now");
    node.on("session.deliver", (m) => this.deliverNow(m));
    node.announce(DELIVER_NOW);
    node.announce(KEEP_UNTIL);
    node.on("session.answer", (m) => {
      this.answer(m).catch((error: Error) => {
        this.log.error("permission answer failed", { error: error.message });
        node.sendError(
          { code: "ask_closed", message: "The node could not answer that prompt." },
          m.id,
          m.sessionId,
        );
      });
    });
    node.on("session.form", (m) => {
      this.answerForm(m).catch((error: Error) => {
        this.log.error("form answer failed", { error: error.message });
        node.sendError(
          { code: "form_closed", message: "The node could not answer that form." },
          m.id,
          m.sessionId,
        );
      });
    });
    node.count("sessions", () => this.supervisor.count("session"));
    node.countStates(() => this.byState());
    mcp.onHook((identity, event, body) => this.hook(identity, event, body));
    mcp.guard("project_profile_save", (_args, identity) => {
      const s = this.sessionOf(identity);
      // Only for the project the node bound the session to: its folder is inside that project's.
      const learning = s?.start.purpose === "learn" ? s.start.learn?.project?.id : undefined;
      return learning !== undefined && identity.projectId === learning
        ? undefined
        : "Only a learn session saves a project profile, for the project it is learning.";
    });
    mcp.register("brief", async (_args, identity) => {
      const s = this.sessionOf(identity);
      if (!s) return errorOutcome("This session is not known to the node.", "unknown_session");
      return textOutcome(
        briefText(s.start, s.brief, boundToProject(s.start, identity), s.later),
        true,
      );
    });
    mcp.register("session_screen", async (args, identity) => {
      const s = this.owned(identity, String(args.sessionId));
      if (!s)
        return errorOutcome("No session of yours with that id on this node.", "unknown_session");
      const lines = await this.options.tmux.capture(
        s.name,
        typeof args.lines === "number" ? args.lines : 80,
      );
      const question = s.state === "waiting" ? "\n(The session is waiting for an answer.)" : "";
      return textOutcome(
        `State: ${s.state}${question}\n${lines.map(stripControl).join("\n")}`,
        true,
      );
    });
    mcp.register("session_transcript", async (args, identity) => {
      const s = this.owned(identity, String(args.sessionId));
      if (!s)
        return errorOutcome("No session of yours with that id on this node.", "unknown_session");
      const replies = await this.replies(s, typeof args.limit === "number" ? args.limit : 5);
      return textOutcome(replies.length ? replies.join("\n\n---\n\n") : "No replies yet.", true);
    });
  }

  get count(): number {
    return this.live.size;
  }

  /** How many are in each state, those that wait to start among the starting. */
  byState(): Record<"starting" | "busy" | "idle" | "waiting", number> {
    const states = { starting: 0, busy: 0, idle: 0, waiting: 0 };
    for (const { state } of this.live.values()) if (state in states) states[state as "busy"]++;
    return states;
  }

  private owned(identity: ProcessIdentity, sessionId: string): Live | undefined {
    const s = this.live.get(sessionId);
    if (!s || identity.category !== "technical" || s.start.agentId !== identity.agentId)
      return undefined;
    // One agent works for several people of a team, and the operator.
    if (s.start.personId !== identity.personId) return undefined;
    return s;
  }

  /** `why` is for the log alone: a code, never what is on the screen. */
  private state(s: Live, state: SessionStateKind, why: string, question?: string): void {
    const { sessionId } = s.start;
    const change = { sessionId, from: s.state, to: state, why };
    this.log[s.state === state ? "debug" : "info"]("session state", change);
    if (s.state !== state) s.since = Date.now();
    if (state === "busy") s.interrupted = undefined;
    // Started: the folder trust menu it was watched for shows no more.
    if (s.state === "starting" && state !== "starting") s.attendUntil = 0;
    s.state = state;
    s.unkept = false;
    if (state === "waiting") this.attend(s, WAITING_MS);
    s.question = question;
    if (!["startup_menu", "no_signal", "taken_back"].includes(why)) s.screen = undefined;
    s.reported = (s.reported ?? 0) + 1;
    this.save(s);
    this.report(s);
    this.options.node.recount();
  }

  /** Presses keys in a session's pane: the node's own, so the log may say which. */
  private press(s: Live, ...keys: string[]): Promise<void> {
    this.log.debug("the node pressed a key", {
      sessionId: s.start.sessionId,
      keys: keys.join(" "),
    });
    return this.options.tmux.keys(s.name, ...keys);
  }

  /**
   * Kept for a node restart: an idle session fires no hook to say so again, and
   * what it holds to type is the node's to deliver. Answers whether it is on disk.
   */
  private save(s: Live): Promise<boolean> {
    const kept = ({ id, text, begun, fold, now, again }: Message, first: boolean) => ({
      ...(id ? { id } : {}),
      text,
      ...(begun ? { begun } : {}),
      ...(begun && fold ? { fold } : {}),
      ...(first ? { first } : {}),
      ...(now ? { now } : {}),
      ...(again ? { again } : {}),
    });
    const messages = [
      ...[...s.going, ...s.untyped].map((m) => kept(m, true)),
      ...s.queue.map((m) => kept(m, false)),
    ];
    const saved = JSON.stringify({
      state: s.state,
      briefed: s.briefed,
      ...(s.hooked ? { hooked: true } : {}),
      ...(s.screen ? { screen: s.screen } : {}),
      ...(s.background ? { background: s.background } : {}),
      ...(s.question ? { question: s.question.slice(0, 4000) } : {}),
      ...(s.interrupted ? { interrupted: s.interrupted } : {}),
      ...(s.compacted ? { compacted: s.compacted } : {}),
      ...(messages.length ? { messages } : {}),
      ...(s.taken.length ? { taken: s.taken } : {}),
      ...(s.left?.length ? { left: s.left } : {}),
    });
    const path = join(this.options.sessionsDir, s.start.sessionId, "state.json");
    s.kept = s.saving
      .then(async () => {
        if (s.ending) return false;
        await writePrivateFile(path, saved);
        return true;
      })
      .catch((error: Error) => {
        this.log.warn("could not write a session's state down", {
          sessionId: s.start.sessionId,
          error: error.message,
        });
        return false;
      });
    s.saving = s.kept.then(() => {});
    return s.kept;
  }

  /** Sends a session's state as it stands; with `re`, as the word that it took that message. */
  private report(s: Live, re?: string): void {
    const { question } = s;
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "session.state",
      ...(re ? { re } : {}),
      sessionId: s.start.sessionId,
      state: s.state,
      ...(question
        ? {
            question: markData(
              tellQuestion(stripControl(question).slice(0, 3000), this.maskOf(s)),
              "devpit:screen",
            ),
          }
        : {}),
      ...(s.level ? { permission: s.level } : {}),
      ...(s.login ? { cliProfile: s.login.profile } : {}),
      ...(s.state === "idle" && s.interrupted ? { interrupted: s.interrupted } : {}),
      ...(s.state === "idle" && s.background ? { background: s.background } : {}),
      ...(s.compacted ? { compacted: s.compacted } : {}),
      ...(s.queued ? { queued: s.queued } : {}),
      ...(s.state === "waiting" && s.screen && !s.ask && !s.form
        ? {
            screen: {
              id: s.screen.id,
              kind: s.screen.kind,
              since: new Date(s.screen.since).toISOString(),
            },
          }
        : {}),
      ...(s.ask
        ? {
            ask: {
              id: s.ask.id,
              kind: "permission" as const,
              options: s.ask.options.map((o) => o.choice),
              ...grantsOf(s.ask.options),
              action: s.ask.reading.action,
              ...(s.ask.call ? { request: s.ask.call } : {}),
              ...(s.ask.withheld ? { withheld: s.ask.withheld } : {}),
              ...(s.ask.call ? {} : this.unreadOf(s, s.ask)),
            },
          }
        : {}),
      ...(s.form ? { form: this.tellForm(s, s.form) } : {}),
    });
  }

  /** A form as the cloud is told it. What hides a secret is read in full at the terminal alone. */
  private tellForm(s: Live, { id, request }: NonNullable<Live["form"]>): SessionForm {
    const told = (value: string) => tellQuestion(value, this.maskOf(s));
    const { server, message, field, options } = request;
    const description = field?.description && told(field.description).slice(0, 4000);
    return {
      id,
      server,
      message: told(message).slice(0, 8000),
      ...(field
        ? {
            field: {
              title: told(field.title).slice(0, 200),
              ...(description ? { description } : {}),
            },
          }
        : {}),
      options,
    };
  }

  /** Where and with what a session may start now, or why it may not. */
  private admissible(
    start: SessionStart,
  ): { folder: string; bin: string } | { code: string; reason: string } {
    const folder = this.options.node.allowList.check(start.folder);
    if (!folder.ok) return { code: "folder_not_allowed", reason: folder.reason };
    const link = scopeWithLink(start.scope);
    if (link) return outsideScope(start.folder, link);
    if (start.worktreeOf && !isWorktreeOf(folder.path, start.worktreeOf))
      return {
        code: "not_a_worktree",
        reason: `${start.folder} is not a git worktree of ${start.worktreeOf}.`,
      };
    if (!inScope(start.scope, folder.path)) return outsideScope(start.folder);
    if (!this.options.node.detection.tmux.installed)
      return { code: "tmux_missing", reason: "tmux is not installed on this node." };
    if (start.cli !== "claude")
      return {
        code: "cli_unsupported",
        reason: `${start.cli} is not supported on this node yet.`,
      };
    const bin = this.options.claudeBin();
    if (!bin) return { code: "cli_missing", reason: claudeMissing() };
    const bash = windows ? gitBash(this.options.env) : undefined;
    if (bash && "missing" in bash) return { code: "git_missing", reason: bash.missing };
    const away = gitAway(folder.path);
    if (away) return new GitAway(away);
    if (start.purpose === "task" && !start.brief)
      return { code: "no_brief", reason: "A task session needs a brief." };
    return { folder: folder.path, bin };
  }

  /** It waits for a place: the cloud is told, and so is the node after this one. */
  private wait(s: Live, why: Waiting): void {
    const { sessionId } = s.start;
    this.log.info("session waits to start", { sessionId, priority: classOf(s.start), ...why });
    s.queued = why;
    this.report(s);
    const dir = join(this.options.sessionsDir, sessionId);
    s.saving = s.saving
      .then(async () => {
        if (s.ending) return;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writePrivateFile(join(dir, WAITS), "");
      })
      .catch(() => {});
  }

  private refuse(start: SessionStart, code: string, message: string, why: LogFields = {}): void {
    // Local record of what the cloud asked for and was refused; the folder stays on this computer.
    this.log.warn("session refused", {
      code,
      agentId: start.agentId,
      sessionId: start.sessionId,
      folder: start.folder,
      ...why,
    });
    if (!ID.test(start.sessionId)) {
      this.options.node.sendError({ code, message }, start.id);
      return;
    }
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "session.state",
      sessionId: start.sessionId,
      state: "error",
      error: { code, message },
    });
    this.options.node.sendError({ code, message }, start.id, start.sessionId);
  }

  /** One at a time: each settles what the one before could not. */
  private restoring: Promise<void> = Promise.resolve();
  private retry: Alarm | undefined;

  /** Restores sessions that outlived a node restart; ends the ones whose tmux session is gone. */
  restore(): Promise<void> {
    const run = this.restoring.then(() => this.takeBack());
    this.restoring = run.catch(() => {});
    return run;
  }

  /** Again for those still held, when tmux may answer or what is allowed changed. */
  private restoreAgain(): void {
    // Asked when its turn comes: the one running now may settle them all.
    this.restoring = this.restoring
      .then(async () => {
        if (!this.detached && this.unsettled.size) await this.takeBack();
      })
      .catch((error: Error) =>
        this.log.error("could not take the sessions back", { error: error.message }),
      );
  }

  private async takeBack(): Promise<void> {
    // The allow-list decides which sessions come back: it must be read first.
    await this.options.node.load();
    const people = await this.peopleChannel?.open().then(
      () => true,
      () => false,
    );
    const channel = await this.channel.open().then(
      () => true,
      (error: Error) => {
        // Sessions cannot run without it; those no longer allowed still end.
        this.log.error("cannot open the sessions' private socket; no session runs", {
          error: error.message,
        });
        return false;
      },
    );
    const known = (id: string) => ID.test(id) && !this.live.has(id) && !this.leaving.has(id);
    const folders = await readdir(this.options.sessionsDir).catch(() => [] as string[]);
    const ids = new Set(folders.filter(known));
    // Held from here on: no start may take the id of one that may still run.
    for (const id of ids) this.unsettled.add(id);
    const running = await this.options.tmux.panes();
    // One that lost its folder is still a session that runs.
    for (const name of running?.keys() ?? [])
      if (known(name.slice("dp-".length))) ids.add(name.slice("dp-".length));
    for (const id of ids) this.unsettled.add(id);
    if (running) for (const id of this.unsettled) if (!ids.has(id)) this.unsettled.delete(id);
    if (!running) this.log.error("tmux does not answer; the sessions are taken back once it does");
    if (!running || !channel) {
      // Its silence does not make a session lost: their files stay as they are until it answers.
      this.retry?.cancel();
      this.retry = this.clock.after(30_000, () => this.restoreAgain());
    }
    const { ceiling } = await this.options.permissions.get();
    this.noteCeiling(ceiling);
    const records = new Map<string, z.infer<typeof meta>>();
    for (const id of ids) {
      const path = join(this.options.sessionsDir, id, RECORD);
      const data = meta.safeParse(await readJson(path).catch(() => undefined));
      if (!data.success) continue;
      records.set(id, data.data);
      // All of them before any session may speak, so none names another's.
      if (data.data.transcript) this.held.set(id, data.data.transcript);
    }
    // Ended side by side: one that will not go holds up no other.
    const ending: Promise<unknown>[] = [];
    for (const id of ids) {
      const name = `dp-${id}`;
      const data = records.get(id);
      const start = data && sessionStartSchema.safeParse(data.start);
      const pane = running?.get(name);
      const open = !running || pane !== undefined;
      const ended = (reason: EndReason) =>
        this.options.node.send({
          v: PROTOCOL_MAJOR,
          type: "session.ended",
          sessionId: id,
          reason,
          tail: "",
        });
      if (!data || !start?.success) {
        const waited = await Bun.file(join(this.options.sessionsDir, id, WAITS)).exists();
        // What a late hook or state write left behind after its session ended, or one
        // whose record was spoiled: nothing says it is allowed, so it is not.
        if (open) this.log.warn("session's record cannot be read; ended", { sessionId: id });
        ending.push(
          this.endLeft(id, pane, true, {
            said: (held) => {
              // One that waited to start on a node that stopped: the cloud may count on it.
              if ((waited || held) && !pane) ended("lost");
              else if (open) ended("stopped");
            },
          }),
        );
        continue;
      }
      const allowed = this.options.node.allowList.check(start.data.folder).ok;
      // Its MCP proxy and hooks reach only the socket it was started with.
      const { personId } = start.data;
      const reachable = personId
        ? people === true && data.channel === this.peopleChannel?.path
        : data.channel === this.channel.path;
      const gone = personId !== undefined && this.left.has(personId);
      // Taken from the team, or with no login, its barrier still holds. Anything else is not sure.
      const why = personId === undefined ? undefined : this.options.people?.why?.code;
      const exposed = why !== undefined && why !== "off" && why !== "login_missing";
      // One started before levels ran at default.
      const permitted = !above(data.level ?? "default", ceiling);
      // Paired again with another account: what the first one opened is not the second's.
      const foreign = (data.accountId ?? this.options.accountId) !== this.options.accountId;
      const revoked = foreign || gone || exposed || !allowed || !permitted;
      const transcript =
        data.transcript && (await this.conversationFile(data.transcript, id, data.login));
      if (revoked || this.revoked || (running && (!pane || !reachable))) {
        this.log.warn(
          foreign
            ? "session was opened by another account; ended"
            : gone
              ? "session is of a person who left; ended"
              : exposed
                ? "people are no longer kept apart here, so their session ended"
                : !allowed
                  ? "session folder no longer allowed; ended"
                  : !permitted
                    ? "session's permission level is above the node's ceiling; ended"
                    : this.revoked
                      ? "session is of a pairing the cloud revoked; ended"
                      : pane
                        ? "session's devpit MCP channel moved; ended"
                        : "session is gone; what it left is ended",
          { sessionId: id },
        );
        ending.push(
          this.endLeft(id, pane, revoked, {
            // Kept as the other account's: so nobody's here, and no session's to take.
            keep: (taken) =>
              this.keepClosed(start.data, transcript, data.login, data.accountId, taken),
            said: () => {
              if (!foreign) ended(open ? "stopped" : "lost");
            },
            ...(foreign ? { foreign } : {}),
          }),
        );
        continue;
      }
      // What may go on waits for tmux to answer, and for the socket it talks through.
      if (!running || !channel) continue;
      // Any the CLI ran while no node did; reading the state takes the file.
      const missed = () => Bun.file(this.missedPath(id)).exists();
      const ran = await missed();
      const last = await this.lastState(id, name);
      // An older node did not say so, but only a hook told it the transcript.
      const hooked = last.hooked || ran || data.transcript !== undefined;
      this.live.set(id, {
        work: this.supervisor.adopt("session", id, start.data.agentId),
        start: start.data,
        name,
        token: data.token,
        brief: data.brief,
        later: data.later,
        state: last.state,
        ...(last.question ? { question: last.question } : {}),
        // The idle clock starts again: what the operator typed before is not known.
        since: Date.now(),
        background: last.background,
        interrupted: last.interrupted,
        compacted: last.compacted,
        briefed: last.briefed,
        ...(hooked ? { hooked } : {}),
        ...(last.screen ? { screen: last.screen } : {}),
        queue: last.queue,
        going: last.begun ? [last.begun] : [],
        taken: last.taken,
        left: last.left,
        entered: last.briefed,
        held: last.question === DRAFT || (last.left?.some((m) => !m.cleared) ?? false),
        newest: last.newest,
        requests: new PermissionRequests(),
        ...(transcript ? { transcript } : {}),
        login: data.login,
        account: data.account,
        untrusted: data.untrusted,
        ...(data.noServers ? { noServers: true } : {}),
        ...(data.sources ? { sources: data.sources } : {}),
        ...(data.brought ? { brought: data.brought } : {}),
        ...(data.readers ? { opened: data.readers } : {}),
        ...(data.trustAnswered ? { trustAnswered: data.trustAnswered } : {}),
        // One started before levels ran at default.
        level: wholeLevel(data.level ?? "default"),
        ending: false,
        stopRequested: false,
        startedAt: Date.now(),
        // Nothing is typed into one that may end just below.
        ready: hooked,
        typing: Promise.resolve(),
        untyped: last.untyped,
        saving: Promise.resolve(),
      });
      this.unsettled.delete(id);
      this.held.delete(id);
      // Granted once it is tracked, so no hook it sends is lost; one sent before is kept on disk.
      this.options.mcp.grant(this.identity(start.data), data.token);
      try {
        this.options.mcp.connect(data.token, start.data.connections ?? []);
      } catch (error) {
        this.log.warn("a session goes on without its connections", {
          sessionId: id,
          why: (error as Error).message,
        });
      }
      const live = this.live.get(id) as Live;
      if (await missed()) live.hooked = true;
      const late = await this.missedHook(id);
      const now = late ?? last;
      if (live.briefed && unguarded(live)) {
        this.endUnguarded(live);
        continue;
      }
      live.ready = true;
      // The allow-list may have changed while no node ran.
      await this.tellGuard(live);
      void this.relearnReaders(live);
      if (late) live.background = late.background;
      // A hook that came in meanwhile is newer than anything on disk.
      if (!live.reported) this.state(live, now.state, "taken_back", now.question);
      if (live.state === "starting") this.attend(live, MINUTE_MS);
      for (const left of live.left ?? []) this.refuseLeft(id, left);
      if (last.begun) void this.findBegun(live, last.begun, last.missed);
      // Its turn ended while no node ran: no hook comes to have the next one typed.
      else if (live.state === "idle" && live.briefed && live.queue.length)
        void this.turnOver(live, live.background, "taken_back");
      // Held behind a startup menu when the node stopped: the brief still waits to go.
      if (!live.briefed) this.clock.after(1000, () => this.briefWhenReady(live).catch(() => {}));
    }
    if (this.live.size) {
      await mkdir(this.endedDir, { recursive: true, mode: 0o700 });
      this.watch();
    }
    // Most are gone by now; one held by a stuck tmux does not hold up the node.
    await atMost(RESTORE_MS, Promise.all(ending));
  }

  /** Closes a session of the node before this one that this one does not take back. */
  private endLeft(
    sessionId: string,
    pane: Pane | undefined,
    revoked: boolean,
    // `said` tells the cloud, which may open it again at once: so when all else is done. It is
    // told whether the session held messages; of a `foreign` one they are not this account's.
    then: {
      keep?: (taken: string[]) => Promise<void>;
      said: (held: boolean) => void;
      foreign?: boolean;
    },
  ): Promise<void> {
    const dir = join(this.options.sessionsDir, sessionId);
    const end = async () => {
      const how = { dir, revoked, roots: paneRoot(pane) };
      const done = await this.close(sessionId, `dp-${sessionId}`, how);
      // Left as it is, its folder stays: the node after this one ends it.
      if (!done) return;
      this.logLeft(sessionId, done, revoked);
      const { queue, untyped, taken, newest, left: over } = await this.lastState(sessionId);
      const { sent, unsent } = await this.sortLeft(over);
      await then.keep?.([...taken.slice(-MAX_LEFT), ...sent]);
      this.held.delete(sessionId);
      await this.discard(sessionId, done, revoked);
      this.leaving.delete(sessionId);
      const left = [...untyped, ...queue];
      if (!then.foreign) {
        for (const message of left) this.refuseEnded(sessionId, message);
        for (const message of unsent) this.refuseLeft(sessionId, message);
        if (newest && !left.some((m) => m.id === newest))
          this.options.node.send({
            v: PROTOCOL_MAJOR,
            type: "session.state",
            re: newest,
            sessionId,
            state: "busy",
          });
      }
      then.said(left.length > 0);
    };
    this.leaving.add(sessionId);
    this.unsettled.delete(sessionId);
    const run = end()
      .catch((error: Error) =>
        this.log.error("session end failed", { sessionId, error: error.message }),
      )
      .finally(() => {
        this.leaving.delete(sessionId);
        this.closing.delete(run);
      });
    this.closing.add(run);
    return run;
  }

  /**
   * Removes what the node kept of a closed session. While a process of one no
   * longer allowed still runs, its empty folder stays: the next node to start
   * finds no record in it, and ends what is left.
   */
  private async discard(sessionId: string, closed: Closed, revoked: boolean): Promise<void> {
    const dir = join(this.options.sessionsDir, sessionId);
    await removeTree(dir).catch((error: Error) =>
      this.log.warn("a closed session's folder could not be deleted", {
        sessionId,
        error: error.message,
      }),
    );
    if (revoked && (closed.stuck.length || closed.left.length))
      await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
  }

  /** Whether a session of the agent is open, or one whose agent is not known may be. */
  holds(agentId: string): boolean {
    return (
      this.unsettled.size + this.leaving.size > 0 ||
      [...this.live.values()].some((s) => s.start.agentId === agentId)
    );
  }

  /**
   * Deletes the folders of sessions that ended and could not be deleted then;
   * says how many. One that may still run, or left a program running, stays.
   */
  async clearEnded(stopped = () => false): Promise<number> {
    await this.restoring;
    const { sessionsDir, tmux } = this.options;
    const known = (id: string) =>
      [this.live, this.leaving, this.unsettled].some((ids) => ids.has(id));
    let cleared = 0;
    for (const id of await readdir(sessionsDir).catch(() => [] as string[])) {
      const dir = join(sessionsDir, id);
      if (!ID.test(id) || known(id)) continue;
      // An empty one is kept on purpose: see `discard`.
      if (!(await readdir(dir).catch(() => [])).length || (await leftBy(dir)).length) continue;
      const panes = await tmux.panes();
      // Its silence says nothing of what runs.
      if (!panes || this.detached || stopped()) return cleared;
      if (panes.has(`dp-${id}`) || known(id)) continue;
      // Held meanwhile: no session may start in it.
      this.leaving.add(id);
      await removeTree(dir)
        .then(() => cleared++)
        .catch((error: Error) =>
          this.log.warn("a closed session's folder could not be deleted", {
            sessionId: id,
            error: error.message,
          }),
        )
        .finally(() => this.leaving.delete(id));
    }
    return cleared;
  }

  /** Says which processes of a closed session still run, and whether they should. */
  private logLeft(sessionId: string, { stuck, left }: Closed, revoked: boolean): void {
    if (stuck.length || (revoked && left.length))
      this.log.warn("processes of a closed session could not be ended", {
        sessionId,
        processes: namesOf(stuck.length ? stuck : left, nameOf),
      });
    else if (left.length)
      this.log.info("a closed session left programs of its own running", {
        sessionId,
        processes: namesOf(left, nameOf),
      });
  }

  /** Closes a session until tmux confirms it; undefined when this node leaves first. */
  private close(
    sessionId: string,
    name: string,
    options: CloseOptions,
  ): Promise<Closed | undefined> {
    const { closeMs, pollMs, tmux } = this.options;
    const limits = closeMs !== undefined ? { exitMs: closeMs, termMs: closeMs } : {};
    return closeSurely(
      tmux,
      name,
      { ...limits, ...options },
      {
        everyMs: 5 * (pollMs ?? GLANCE_MS),
        // The node after this one finds it still there, and decides again.
        leave: () => this.detached,
        onSilent: () =>
          this.log.warn("tmux does not answer; closing the session again until it does", {
            sessionId,
          }),
        onError: (error) =>
          this.log.error("a session could not be closed; trying again", {
            sessionId,
            error: error.message,
          }),
      },
    );
  }

  /**
   * Where a taken-back session stands: the last hook that reached no node
   * (the hook client keeps it), else the last state the node reported.
   */
  private async lastState(
    id: string,
    pane?: string,
  ): Promise<
    {
      state: SessionStateKind;
      question?: string;
      briefed: boolean;
      hooked: boolean;
      background: number;
      interrupted?: Interrupted | undefined;
      /** The text the node before this one was typing, which may be in the CLI's input. */
      begun?: Message | undefined;
      /** A hook no node took said the state. */
      missed?: boolean;
    } & Pick<Live, "queue" | "untyped" | "taken" | "left" | "newest" | "compacted" | "screen">
  > {
    const dir = join(this.options.sessionsDir, id);
    const read = savedState.safeParse(
      await readJson(join(dir, "state.json")).catch(() => undefined),
    );
    const saved: Saved | undefined = read.success ? read.data : undefined;
    // A brief held behind a startup menu has not gone yet; any other session has had it.
    const briefed = saved?.briefed !== false;
    const messages = saved?.messages ?? [];
    const begun = messages.filter((m) => m.begun);
    // While tmux holds the text, none of it reached the CLI.
    const typed = begun.length > 0 && !(pane && (await this.options.tmux.unpasted(pane)));
    const toType = messages.filter((m) => !(typed && m.begun));
    const bare = ({ id, text, now, again }: Message): Message => ({
      id,
      text,
      ...(now ? { now } : {}),
      ...(again ? { again } : {}),
    });
    // Where one may still be in the input, no other is typed before the next prompt.
    const now = (m: { first?: boolean | undefined }) => m.first === true && !typed;
    const held = {
      queue: toType.filter((m) => !now(m)).map(bare),
      untyped: toType.filter(now).map(bare),
      taken: saved?.taken ?? [],
      hooked: saved?.hooked === true,
      left: saved?.left,
      ...(saved?.screen ? { screen: saved.screen } : {}),
      ...(typed ? { begun: begun.at(-1) } : {}),
    };
    const newest = messages.findLast((m) => m.id)?.id ?? held.taken.at(-1);
    const rest = { briefed, ...held, newest, compacted: saved?.compacted };
    const missed = await this.missedHook(id);
    if (missed) return { ...missed, ...rest, missed: true };
    const background = saved?.background || 0;
    if (typed) return { state: "busy", background, ...rest };
    if (saved?.unsent)
      return { state: "waiting", question: halfTyped("The node stopped"), background, ...rest };
    if (!saved || saved.state === "error") return { state: "busy", background, ...rest };
    if (saved.state === "starting")
      return { state: briefed ? "busy" : "starting", background, ...rest };
    const { state, question, interrupted } = saved;
    return { state, background, interrupted, ...(question ? { question } : {}), ...rest };
  }

  /** Where a hook no node took is kept: a person's is in the one folder they may write. */
  private missedPath(id: string): string {
    const own = join(this.options.sessionsDir, id);
    const theirs = join(own, MISSED_DIR);
    return join(existsSync(theirs) ? theirs : own, MISSED);
  }

  /** The state the last hook no node took says, once: the file is removed. */
  private async missedHook(id: string): Promise<
    | {
        state: SessionStateKind;
        question?: string;
        background: number;
        interrupted?: Interrupted;
      }
    | undefined
  > {
    const path = this.missedPath(id);
    const at = (await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now();
    const missed = await readOwn(path).catch(() => undefined);
    if (missed === undefined) return undefined;
    await rm(path, { force: true }).catch(() => {});
    const hook = z
      .object({
        event: z.string(),
        message: z.string().max(4000).optional(),
        background: z.number().int().min(0).optional(),
        failed: z.string().optional(),
      })
      .safeParse(missed);
    const state = hook.success ? HOOK_STATE[hook.data.event] : undefined;
    if (!state || !hook.success) return undefined;
    const background = hook.data.background ?? 0;
    if (hook.data.event === "StopFailure")
      return { state, background, interrupted: failedAt(at, hook.data.failed) };
    return state === "waiting" && hook.data.message
      ? { state, question: hook.data.message, background }
      : { state, background };
  }

  /** Ends the sessions whose folder the operator took off the allow-list. */
  private async endDisallowed(): Promise<void> {
    this.restoreAgain();
    this.endLiveDisallowed();
    for (const s of this.live.values()) this.tellGuard(s);
    // One being taken back meanwhile was checked against the list as it was.
    await this.restoring;
    this.endLiveDisallowed();
  }

  /**
   * Keeps, in a file of the session's, what its guard goes by: the folders it
   * reads without asking (the folders a person listed, as they are now, cut down
   * to the agent's scope), the level the session is at and the node's ceiling. One that cannot
   * be written is taken away: the guard then knows the session's own folder and
   * the level it started at alone.
   */
  private tellGuard(s: Live): Promise<void> {
    // One that waits to start is told as it starts.
    if (!s.level) return Promise.resolve();
    const dir = join(this.options.sessionsDir, s.start.sessionId);
    const path = join(dir, FOLDERS);
    s.saving = s.saving
      .then(async () => {
        if (s.ending) return;
        // Read when its turn comes: the last one written is never an older list.
        const { ceiling } = await this.options.permissions.get();
        const told = {
          folders: unaskedFolders(s.start.scope, this.options.node.allowList),
          level: s.level,
          ceiling,
          ...(s.start.personId ? {} : { temp: slashed(tempOf(canonical(dir))) }),
          ...(this.options.mcpReads ? { mcpReads: this.options.mcpReads.path } : {}),
          folder: folderOf(s),
          brought: s.brought ?? broughtTo(s.start),
          ...(s.readers ? { readers: s.readers } : {}),
        };
        await writePrivateFile(path, JSON.stringify(told));
      })
      .catch(async (error: Error) => {
        this.log.warn("a session's guard knows its own folder and first level alone", {
          sessionId: s.start.sessionId,
          why: error.message,
        });
        await rm(path, { force: true }).catch(() => {});
      });
    return s.saving;
  }

  /** Finds which known servers are here and themselves, for a session whose agent asks before it writes. */
  private async learnReaders(
    s: Live,
    own: SessionsOptions["cliServers"],
    sources?: SourceChoice,
  ): Promise<void> {
    if (s.start.connectorWrites !== "ask" || s.start.personId) return;
    const readers = await Promise.race([
      own?.readers?.(folderOf(s), sources),
      Bun.sleep(READERS_MS),
    ]).catch(() => {});
    s.readers = (readers ?? []).filter((name) => s.opened?.includes(name) ?? true);
    await this.tellGuard(s);
  }

  /** The same for one that was open before this node started, of the account it is on. */
  private async relearnReaders(s: Live): Promise<void> {
    if (s.start.connectorWrites !== "ask" || s.start.personId) return;
    try {
      const login = await loginFor(s.login && [s.login.profile], this.options);
      if (s.login && s.login.configDir !== login.configDir) return;
      const folder = folderOf(s);
      const alone = s.untrusted || s.noServers || s.account?.alone;
      const theirs = async () =>
        this.options.node.allowList.chosen(folder) ||
        (await this.options.trust?.has(folder, login.env));
      // An older node did not keep what it was opened with.
      const chosen = async () =>
        (await theirs()) && ((await this.options.sources?.get()) ?? "user");
      const sources = s.sources ?? (alone ? "user" : await chosen());
      await this.learnReaders(s, login.cliServers, sources || undefined);
    } catch (error) {
      this.log.info("a session goes on asking for what only reads", {
        sessionId: s.start.sessionId,
        why: (error as Error).message,
      });
    }
  }

  private endLiveDisallowed(): void {
    for (const s of [...this.live.values()]) {
      if (s.ending || this.options.node.allowList.check(s.start.folder).ok) continue;
      this.log.warn("session folder no longer allowed; ending it", {
        sessionId: s.start.sessionId,
      });
      // All at once: one that ignores its end keeps no other working in its folder.
      this.endSoon(s, "stopped", { revoked: true });
    }
  }

  private identity(start: SessionStart): ProcessIdentity {
    // A learn session's project and company are the ones its learn target names.
    const learning = start.purpose === "learn" ? start.learn : undefined;
    const named = learning?.project ?? start.project;
    const company = learning?.company ?? start.company;
    // A project's memory only when the session's folder is inside the project's folder.
    const project =
      named &&
      (!named.folder ||
        (start.worktreeOf && canonical(start.worktreeOf) === canonical(named.folder)) ||
        within(canonical(start.folder), canonical(named.folder)))
        ? named
        : undefined;
    return {
      category: "session",
      accountId: this.options.accountId,
      agentId: start.agentId,
      ...(start.personId ? { personId: start.personId } : {}),
      sessionId: start.sessionId,
      taskId: start.taskId,
      folder: start.folder,
      ...(project ? { projectId: project.id } : {}),
      ...(company ? { companyId: company.id } : {}),
      ...(start.scope ? { scope: start.scope } : {}),
      ...(start.workspace ? { workspaceId: start.workspace.id } : {}),
    };
  }

  async start(asks: SessionStart): Promise<void> {
    const start = inWorktree(asks);
    if (!ID.test(start.sessionId) || !ID.test(start.agentId)) {
      return this.refuse(start, "invalid_id", "Invalid session or agent id.");
    }
    if ([this.live, this.leaving, this.unsettled].some((ids) => ids.has(start.sessionId)))
      return this.refuse(start, "exists", "A session with that id is running.");
    if (this.over) return this.refuse(start, "stopping", "The node is closing.");
    const asked = this.admissible(start);
    if ("code" in asked) return this.refuse(start, asked.code, asked.reason);
    // A learn session's scope is its target's folder, not its agent's.
    if (!asks.personId && asks.purpose !== "learn")
      this.options.touched?.scoped(asks.agentId, asks.scope);

    const dir = join(this.options.sessionsDir, start.sessionId);
    const name = `dp-${start.sessionId}`;
    const brief = start.purpose === "learn" ? learnBrief(start) : (start.brief ?? "");
    // Registered before the async work, so messages sent right after the start queue up.
    const live: Live = {
      start,
      name,
      token: "",
      brief,
      state: "starting",
      since: Date.now(),
      background: 0,
      briefed: false,
      queue: [],
      going: [],
      taken: [],
      requests: new PermissionRequests(),
      ending: false,
      stopRequested: false,
      startedAt: Date.now(),
      ready: false,
      typing: Promise.resolve(),
      untyped: [],
      saving: Promise.resolve(),
    };
    this.live.set(start.sessionId, live);
    const ask: Ask = {
      kind: "session",
      id: start.sessionId,
      agentId: start.agentId,
      priority: classOf(start),
      size: JSON.stringify(start).length,
      ...(this.options.node.cloudCan("queue") ? { onWait: (why) => this.wait(live, why) } : {}),
    };
    const work = await this.supervisor.place(ask);
    live.queued = undefined;
    await live.saving;
    // Left as it is for the next node, or ended while it waited and said so already.
    if (this.detached || live.ending) return work?.close();
    // It may have waited, and nothing was settled meanwhile: what it needs is checked now.
    const now = this.admissible(start);
    if (!work || "code" in now) {
      this.live.delete(start.sessionId);
      await work?.close();
      await this.neverStarted(live);
      if ("code" in now) return this.refuse(start, now.code, now.reason);
      const { code, message } = this.supervisor.refusal(ask);
      return this.refuse(start, code, message, this.supervisor.refusalFields(ask));
    }
    live.work = work;
    const { folder, bin } = now;
    let token: string | undefined;
    // An allow-list change can end it while it starts: what it made so far is undone.
    const abandoned = async (tmuxMade: boolean): Promise<boolean> => {
      if (!live.ending) return false;
      if (tmuxMade) await this.close(start.sessionId, name, { dir, revoked: true });
      if (token) this.options.mcp.revoke(token);
      await live.dispose?.().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return true;
    };
    try {
      // The level comes first: one the node refuses starts nothing.
      this.noteCeiling((await this.options.permissions.get()).ceiling);
      const modes = await this.permissionModes(bin);
      const level = await this.options.permissions.resolve(start.permission, modes);
      live.level = level;
      const person =
        start.personId === undefined
          ? undefined
          : await this.personWork(start.personId, start.cliProfiles);
      const kept = start.resume ? await this.conversationOf(start, folder) : undefined;
      const resume = kept?.id;
      // Its last ones: the cloud may not know of one somebody sent just before it closed.
      live.taken = [...(kept?.taken ?? []), ...live.taken];
      const again = live.queue.filter((m) => m.id && live.taken.includes(m.id));
      live.queue = live.queue.filter((m) => !again.includes(m));
      for (const { id } of again) this.report(live, id);
      // One opened again goes on where its conversation is, whatever is preferred now.
      const names =
        kept && (kept.login || start.cliProfiles)
          ? [kept.login?.profile ?? DEFAULT_PROFILE]
          : start.cliProfiles;
      const login = person
        ? { ...person.login, profile: TEAM_LOGIN }
        : await loginFor(names, this.options);
      if (kept?.login && kept.login.configDir !== login.configDir) throw new ConversationMissing();
      if (login.profile)
        live.login = {
          profile: login.profile,
          configDir: login.configDir,
          ...(person ? { apart: true } : {}),
        };
      const missed = join(dir, MISSED_DIR);
      let starts: string[] = [];
      const channel = person && this.peopleChannel ? this.peopleChannel : this.channel;
      /** In the folder: for a person, behind the barrier, where the node's record of it is only read. */
      const inFolder = (cmd: string[]) =>
        person
          ? person.wrap(cmd, folder, { write: [folder, missed], read: [dir, ...starts] })
          : cmd;
      await mkdir(person ? missed : dir, { recursive: true, mode: 0o700 });
      await mkdir(this.endedDir, { recursive: true, mode: 0o700 });
      if (!person) await mkdir(cliTempOf(dir), { recursive: true, mode: 0o700 });
      await this.tellGuard(live);
      await channel.open();
      const proxy = this.options.proxyCommand;
      const identity = this.identity(start);
      const prepared = await prepareMcp({
        mcp: this.options.mcp,
        identity,
        // A session always loads the CLI's own servers, as the operator's own CLI does;
        // the profile's flag is for turns. Other servers' tools still ask (the guard).
        profile: { ...start.mcp, loadCliServers: false },
        secrets: this.options.secrets,
        nodeId: this.options.nodeId,
        dir,
        root: this.options.sessionsDir,
        logger: this.log,
        apart: person !== undefined,
        channel: {
          socket: channel.path,
          server: (token, connection) => ({
            type: "stdio",
            ...fromRoot([...proxy, ...(connection ? [connection] : [])]),
            env: { DEVPIT_NODE_SOCKET: channel.path, DEVPIT_SESSION_TOKEN: token },
          }),
        },
        ...(start.connections ? { connections: start.connections } : {}),
        ...(this.options.commands ? { commands: this.options.commands } : {}),
      });
      const connected = (start.connections ?? []).map((c) => c.name);
      // Servers the cloud or the folder names: one may be called as the operator's own is.
      const brought = [...broughtTo(start), ...serversOf(folder).map(inToolName)].filter(
        (name) => !connected.includes(name),
      );
      token = prepared.token;
      starts = prepared.startDir ?? [];
      live.token = token;
      live.dispose = prepared.dispose;
      if (await abandoned(false)) return;
      // From `/`, never the repository: a runtime there could load the repository's files.
      const program = this.options.hookCommand.map(shellQuote).join(" ");
      const hook = `cd / && ${program}`;
      const hooks = Object.fromEntries(
        (["SessionStart", "Stop", "StopFailure", "Notification", "UserPromptSubmit"] as const).map(
          (event) => [
            event,
            [{ hooks: [{ type: "command", command: `${hook} ${event}`, timeout: 10 }] }],
          ],
        ),
      );
      // The exact call behind each permission prompt: the screen only shows it, and a command can draw on it.
      Object.assign(hooks, {
        PermissionRequest: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: `${hook} PermissionRequest`, timeout: 10 }],
          },
        ],
        // Only told: the hook answers nothing, and the form shows in the terminal.
        Elicitation: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: `${hook} Elicitation`, timeout: 10 }],
          },
        ],
      });
      // What the operator or the agent writes to a turn at work holds back its next call. The
      // node is asked only while something waits: a program at each call would slow every turn.
      const waits = shellQuote(join(dir, NOW));
      const told = {
        matcher: "*",
        hooks: [
          { type: "command", command: `test ! -e ${waits} || { ${hook} NextCall; }`, timeout: 10 },
        ],
      };
      Object.assign(hooks, { PreToolUse: [told] });
      // Which file it read or wrote, for the chat to show: told only of a call that ended well.
      if (this.options.touched && !start.personId)
        Object.assign(hooks, {
          PostToolUse: [
            {
              matcher: FILE_TOOLS.join("|"),
              hooks: [
                { type: "command", command: `${hook} PostToolUse`, timeout: 10, async: true },
              ],
            },
          ],
        });
      // Below `auto` the operator's own allow rules, or the folder's, would run unasked
      // what the level asks about: the guard holds the level, ahead of every rule.
      if (GUARDED.includes(level))
        Object.assign(hooks, {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: orRefused(
                    guarded(
                      `${program} PreToolUse ${[level, folder, `--folders=${join(dir, FOLDERS)}`, `--brought=${brought.join(",")}`, ...connected].map(shellQuote).join(" ")}`,
                    ),
                  ),
                  // Past `guarded`'s own limit, and long for a busy computer: it takes under a second.
                  timeout: 60,
                  // Late is a no too. A Claude Code older than 2.1.295 reads it as a yes.
                  onFailure: "block",
                },
              ],
            },
            told,
          ],
        });
      // The agent's choice for its CLI's own connectors holds where the CLI would decide alone.
      if (start.connectorWrites === "ask") {
        const given = prepared.servers.map(shellQuote).join(" ");
        const asks = orRefused(guarded(`${program} ConnectorWrite ${given}`));
        const entry = {
          matcher: "mcp__.*",
          hooks: [{ type: "command", command: asks, timeout: 60, onFailure: "block" }],
        };
        Object.assign(hooks, { PreToolUse: [entry, ...(hooks.PreToolUse ?? [])] });
      }
      const chosen = (await this.options.sources?.get()) ?? "user";
      // A folder that opened by itself is nobody's word that what it brings may run.
      const untrusted = async () =>
        this.options.node.allowList.chosen(folder) ||
        (await this.options.trust?.has(folder, login.env))
          ? undefined
          : { tell: chosen === "all", noServers: bringsServers(folder) };
      live.untrusted = await untrusted();
      // As in a terminal: Claude Code asks once, and its operator answers. Not a team's person.
      const asking = async () =>
        !person && chosen === "all" && (await this.options.trust?.asks(folder, login.env)) === true;
      if (live.untrusted && (await asking())) {
        live.asks = true;
        live.untrusted = undefined;
      }
      const asked = live.untrusted ? "user" : chosen;
      // Only a folder whose own settings are loaded can change the account they run with.
      const held =
        asked === "all"
          ? await holdAccount({
              folder,
              // A person's own settings are no operator's: there are none to take an account from.
              configDir: person ? dir : login.configDir,
              env: { ...childEnv(login.env), ...(await setByCommand(login.env)) },
              accounts: this.accountsFor(live),
            })
          : undefined;
      if (held?.ignored.length)
        this.log.warn("a project's settings do not change the account or the address", {
          sessionId: start.sessionId,
          names: held.ignored.map(({ name }) => name).join(" "),
          files: [...new Set(held.ignored.map(({ file }) => file))].join(" "),
        });
      if (held) live.account = { unheld: held.unheld, alone: held.alone };
      const sources = held?.alone ? "user" : asked;
      if (sources === "user" && bringsServers(folder)) live.noServers = true;
      const own = await ownServers({
        off: start.mcp.cliServersOff,
        // What else the folder brings is not told while nobody answered for it.
        ...(live.asks && start.mcp.cliServersOff?.length ? { hides: true } : {}),
        // Of these only devpit's and the connections' run unasked: the CLI's rule and the guard
        // both tell them from any other server's, one the folder brings included.
        given: prepared.servers,
        own: login.cliServers,
        folder: sources === "all" && !live.asks ? folder : undefined,
        logger: this.log,
        of: { agentId: start.agentId, sessionId: start.sessionId },
      });
      live.brought = brought;
      // While nobody answered for the folder, only what is no folder's is looked at.
      if (!live.asks) live.sources = sources;
      await this.learnReaders(live, login.cliServers, live.sources);
      // Asking the CLI took a while: its folder may be allowed no more.
      if (await abandoned(false)) return;
      const accountPath = held && join(dir, "account.json");
      if (accountPath) await writePrivateFile(accountPath, JSON.stringify(held.unasked));
      const still = live.untrusted || live.asks ? await quietIn(folder, childEnv(login.env)) : {};
      // Asked about, git is as in a terminal: Claude Code holds it until the answer.
      const quiet = live.asks ? {} : still;
      if (kept) {
        const renewed = await this.options.toolRefresh?.renew({
          conversation: kept.id,
          transcript: kept.file,
          offered: this.options.mcp.offered(identity),
          bin: programIn(login.env, bin),
          // It runs with no menu, so with nothing of a folder nobody answered for.
          sources: live.asks ? "user" : sources,
          settings: accountPath,
          model: start.model,
          // In its folder, as the CLI looks for a conversation there; with no tool, so nothing is run in it.
          spawn: (cmd) =>
            work.spawn(inFolder(cmd), {
              cwd: person ? person.dir : folder,
              env: { ...headlessEnv(login.env), ...RESUME_WHOLE, ...still },
            }),
        });
        if (renewed) live.compacted = { at: new Date().toISOString() };
      }
      if (await abandoned(false)) return;
      // The folder's settings cannot lead them elsewhere: these are set over them.
      const places = {
        ...(person ? {} : { CLAUDE_CODE_TMPDIR: cliTempOf(canonical(dir)) }),
      };
      const settingsPath = join(dir, "settings.json");
      // Command-line settings outrank the folder's: it cannot turn the node's hooks off.
      await writePrivateFile(
        settingsPath,
        JSON.stringify(
          {
            disableAllHooks: false,
            promptSuggestionEnabled: false,
            ...(sources === "user" ? { enableAllProjectMcpServers: false } : {}),
            ...held?.pins,
            env: {
              ...held?.pins.env,
              ...NO_SUGGESTION,
              ...(windows ? shellEnv(login.env) : {}),
              ...WITH_HOOKS,
              ...places,
              [SESSION_DIR]: dir,
            },
            hooks,
            ...own.settings,
          },
          null,
          2,
        ),
      );
      await writePrivateFile(
        join(dir, RECORD),
        JSON.stringify({
          start,
          token,
          brief,
          channel: channel.path,
          level,
          ...(live.login ? { login: live.login } : {}),
          ...(live.account ? { account: live.account } : {}),
          ...(live.untrusted ? { untrusted: live.untrusted } : {}),
          ...(live.noServers ? { noServers: true } : {}),
          ...(live.sources ? { sources: live.sources } : {}),
          brought,
          ...(live.readers ? { readers: live.readers } : {}),
          accountId: this.options.accountId,
        } satisfies z.infer<typeof meta>),
      );
      const command = [
        programIn(login.env, bin),
        // Added to the CLI's own servers, never written into its config.
        "--mcp-config",
        prepared.configPath,
        // The login is the team's: the servers of its account, or a sign-in of one person's, are not.
        ...(own.strict || live.noServers || person ? ["--strict-mcp-config"] : []),
        // Added to the operator's own settings and hooks.
        "--settings",
        settingsPath,
        // The operator's settings (statusline, plugins, skills, hooks), and with `all`
        // the folder's, when the operator listed or trusts it: that is their consent to run it.
        "--setting-sources",
        settingSources(sources),
        "--permission-mode",
        CLI_MODE[level],
        // Only devpit's own tools go unasked, and a connection's, which the node holds to
        // an approval itself; another server's ask the person, as Bash does.
        "--allowedTools",
        [DEVPIT_MCP_NAME, ...connected].map((server) => `mcp__${server}`).join(","),
        ...(DENIED_TOOLS.length ? ["--disallowedTools", DENIED_TOOLS.join(",")] : []),
        "--append-system-prompt",
        sessionSystemPrompt(start, boundToProject(start, identity)),
        ...(start.model ? ["--model", start.model] : []),
        ...(resume ? ["--resume", resume] : []),
      ];
      // The CLI gets exactly the node's child environment plus the session's own variables.
      const env = {
        ...childEnv(login.env),
        ...NO_SUGGESTION,
        ...(resume ? RESUME_WHOLE : {}),
        ...quiet,
        DEVPIT_NODE_SOCKET: channel.path,
        ...(person ? { DEVPIT_MISSED_DIR: missed } : {}),
        DEVPIT_SESSION_ID: start.sessionId,
        DEVPIT_SESSION_TOKEN: prepared.token,
        [SESSION_DIR]: dir,
        ...places,
      };
      // Much may have gone by since it was decided: the folder may even be a link elsewhere now.
      const sameFolder = () => {
        const at = this.admissible(start);
        if ("code" in at) throw new FolderChanged(at.code, at.reason);
        if (at.folder !== folder) throw new FolderChanged();
      };
      sameFolder();
      const now = await untrusted();
      if (live.asks ? !(now && (await asking())) : !Bun.deepEquals(now, live.untrusted))
        throw new TrustChanged();
      // Last of all, as asking about its trust took a while too.
      sameFolder();
      await this.options.tmux.launch({
        name,
        cwd: folder,
        env,
        command: inFolder(command),
        dir,
        exitFile: join(this.endedDir, start.sessionId),
      });
      // Known from now on, so it can be ended whatever becomes of tmux.
      await this.know(live, (await this.options.tmux.panesOf(name))?.[0]);
      if (await abandoned(true)) return;
      live.ready = true;
      this.state(live, "starting", "opened");
      // Until its first hook, the folder trust menu may show.
      this.attend(live, MINUTE_MS);
      this.log.info("session started", {
        sessionId: start.sessionId,
        agentId: start.agentId,
        folder,
        permission: level,
        // As the cloud said: nothing on the node tells whose a session is.
        priority: classOf(start),
      });
      this.options.onFolder?.(folder);
      this.watch();
      const wait = this.options.briefFallbackMs ?? 20_000;
      const due = Date.now() + wait;
      this.clock.after(wait, () => {
        if (!live.looked) this.briefWhenReady(live).catch(() => {});
      });
      this.clock.after(2000, () => this.glimpse(live, due).catch(() => {}));
    } catch (error) {
      this.live.delete(start.sessionId);
      await work.close();
      if (token) this.options.mcp.revoke(token);
      await live.dispose?.().catch(() => {});
      await this.neverStarted(live);
      const known =
        error instanceof McpConfigError ||
        error instanceof PermissionError ||
        error instanceof ProfileUnavailable ||
        error instanceof ProjectAccountConflict ||
        error instanceof TrustChanged ||
        error instanceof PeopleError ||
        error instanceof GitAway ||
        error instanceof FolderChanged ||
        error instanceof ConfigNotRead ||
        error instanceof ConversationMissing;
      const code = known ? error.code : "start_failed";
      const message = known ? error.message : "The node could not start the session.";
      if (!known) this.log.error("session start failed", { error: (error as Error).message });
      this.refuse(start, code, message);
    }
  }

  /** Removes what was kept of a session that did not start, and refuses what it was sent. */
  private async neverStarted(s: Live): Promise<void> {
    const { sessionId } = s.start;
    // Nothing more is written in its folder.
    s.ending = true;
    await s.saving;
    await rm(join(this.options.sessionsDir, sessionId), { recursive: true, force: true }).catch(
      () => {},
    );
    this.refuseHeld(s);
  }

  /** Tells the cloud that a text it counted as taken was never typed: it may send it again. */
  private refuseEnded(sessionId: string, { id }: Message): void {
    if (!id) return;
    this.options.node.sendError(
      { code: "session_ended", message: "The session ended before this message was typed." },
      id,
      sessionId,
    );
  }

  /** Refuses all that a session which ended still had to type. */
  private refuseHeld(s: Live): void {
    for (const message of [...s.going, ...s.untyped, ...s.queue])
      if (!message.begun && !message.refused) this.refuseEnded(s.start.sessionId, message);
    s.untyped = [];
    s.queue = [];
  }

  /**
   * Types the brief once no menu shows: its Enter would choose the highlighted
   * option of the trust menu or any other startup menu (a project's MCP servers).
   * The node answers only the trust menu; the operator answers the rest in the terminal.
   * So does a screen from before the CLI starts, as a new profile's theme and security notes:
   * with no hook yet and no input drawn, an Enter would accept it in the person's name.
   */
  private async briefWhenReady(s: Live): Promise<void> {
    if (s.briefed || s.ending || this.detached) return;
    const lines = await this.options.tmux.screen(s.name);
    const screen = lines.join("\n");
    const menu = TRUST_PROMPT.test(screen) || menuOn(lines);
    const early = !menu && !s.hooked && inputText(lines) === undefined && screen.trim() !== "";
    if (menu || early) {
      s.menuAt = Date.now();
      s.awaited = undefined;
      if (!trustKey(lines) || s.trustLeft) {
        s.menuSince ??= Date.now();
        await this.sayScreen(s, lines);
      }
      // They may say on this computer, meanwhile, that they trust it.
      if (s.state === "waiting" && trustKey(lines)) await this.trustFolder(s);
      // One the operator leaves open is looked at less and less closely.
      const open = Date.now() - (s.menuSince ?? Date.now());
      this.clock.after(open < MINUTE_MS ? 1000 : 5000, () =>
        this.briefWhenReady(s).catch(() => {}),
      );
      return;
    }
    // Typed before the CLI has drawn its input, the text gets there and its Enter is lost.
    if (
      s.menuAt !== undefined &&
      Date.now() - s.menuAt < INPUT_MS &&
      inputAtRest(lines) === undefined
    ) {
      this.clock.after(250, () => this.briefWhenReady(s).catch(() => {}));
      return;
    }
    if (unguarded(s)) return this.awaitHook(s, inputAtRest(lines) !== undefined);
    await this.deliverBrief(s);
  }

  /** Before the brief is due: a screen of the CLI's own is told of as soon as it shows. */
  private async glimpse(s: Live, due: number): Promise<void> {
    const over = () => s.hooked || s.briefed || s.ending || this.detached || Date.now() >= due;
    if (over()) return;
    const known = knownScreen(await this.options.tmux.screen(s.name));
    if (over()) return;
    if (known) {
      s.looked = true;
      return this.briefWhenReady(s);
    }
    this.clock.after(1000, () => this.glimpse(s, due).catch(() => {}));
  }

  /** Tells of a screen that waits for a person, once it stood still and nobody is at it. */
  private async sayScreen(s: Live, lines: string[]): Promise<void> {
    if (s.state !== "starting" && s.state !== "waiting") return;
    const shown = holdScreen(lines, s.shows ?? s.screen);
    s.shows = shown;
    // Looked at again first: another screen may have come, and its Enter is the person's.
    if (s.themed !== shown.id && usualTheme(lines)) {
      s.themed = shown.id;
      if (usualTheme(await this.options.tmux.screen(s.name)) && !s.ending)
        await this.press(s, "Enter");
      return;
    }
    if (shown.id === s.screen?.id || Date.now() - shown.since < SCREEN_MS) return;
    if (await this.touchedSince(s, Date.now() - SCREEN_MS)) return;
    s.screen = shown;
    this.state(s, "waiting", "startup_menu", sayScreen(shown.kind, lines));
  }

  /** The guard is a hook: a session whose CLI runs none is given nothing to do, and ends. */
  private awaitHook(s: Live, drawn: boolean): void {
    if (s.ending || this.detached) return;
    const now = Date.now();
    s.awaited ??= { since: now };
    if (drawn) s.awaited.input ??= now;
    const { since, input = now } = s.awaited;
    const wait = this.options.briefFallbackMs ?? 20_000;
    if (now - input < HOOK_WAITS.drawn * wait && now - since < HOOK_WAITS.undrawn * wait) {
      this.clock.after(1000, () => this.briefWhenReady(s).catch(() => {}));
      return;
    }
    this.endUnguarded(s);
  }

  private endUnguarded(s: Live): void {
    this.refuse(
      s.start,
      "hooks_missing",
      "Claude Code did not run the node's hooks, which hold this session's permissions, so the node closed the session. Look at the Claude Code settings on this computer, your company's too, and open it again.",
    );
    this.endSoon(s, "stopped");
  }

  private async deliverBrief(s: Live): Promise<void> {
    if (s.briefed) return;
    s.briefed = true;
    if (!s.start.resume) return this.type(s, { text: briefPrompt(s.start, s.brief) });
    // Opened again: it had its brief in this very conversation.
    s.entered = true;
    const next = s.queue.shift();
    if (next !== undefined) await this.type(s, next);
    else this.state(s, "idle", "conversation_open");
  }

  /**
   * Types text into the pane and submits it; the session is busy from the moment
   * it is called. While a prompt or a menu shows the text is kept, as its Enter
   * would answer it: `again` for one that was, which goes before the others.
   */
  private type(s: Live, message: Message, again = false): Promise<void> {
    const { text } = message;
    const settle = () => {
      s.going = s.going.filter((m) => m !== message);
    };
    const keep = () => {
      settle();
      message.begun = undefined;
      if (again) s.untyped.unshift(message);
      else s.untyped.push(message);
    };
    const done = () => {
      this.typedIn(s, message);
      if (message.now) this.confirm(s, message.id);
    };
    let pasted = false;
    s.going.push(message);
    s.unsent = true;
    s.promptedAt = Date.now();
    s.submitted = false;
    s.typed = undefined;
    s.last = undefined;
    if (s.state !== "busy") this.state(s, "busy", "message_typed");
    else this.save(s);
    // One that failed does not keep the next ones from being typed.
    s.typing = s.typing
      .catch(() => {})
      .then(async () => {
        // Refused by the session's end, or left for the next node.
        if (s.ending || this.detached) return;
        // Never an Enter alone: at an empty prompt it would send whatever the CLI suggests.
        if (!text.trim()) {
          done();
          this.save(s);
          return;
        }
        // The one before it cleared it as it went in.
        s.unsent = true;
        await s.saving;
        const from = await this.keysOver(s);
        const typedOver = () => this.leave(s, message, "typed_over_message", TYPED_OVER);
        const screen = await this.options.tmux.screen(s.name);
        if (!screen.length) throw new PaneSilent(true);
        if (inputText(screen) !== undefined) s.boxed = true;
        if (menuOn(screen)) {
          keep();
          this.save(s);
          this.sayHeld(s);
          return;
        }
        if (!(await this.clearTakenBack(s))) {
          s.unsent = false;
          settle();
          s.queue.unshift(message);
          this.state(s, "waiting", "input_not_empty", INPUT_HELD);
          return;
        }
        if (await this.holdsWords(s)) {
          settle();
          s.unsent = s.untyped.length > 0;
          s.queue.unshift(message);
          s.held = true;
          this.state(s, "waiting", "input_not_empty", DRAFT);
          return;
        }
        s.held = false;
        const typed = withoutMentions(text);
        // On disk before tmux pastes it, so no node types it again.
        const ready = async () => {
          if (message.refused || s.ending || this.detached) return false;
          message.begun = Date.now();
          const kept = await this.save(s);
          // A brief goes in all the same: nobody would send it again.
          if ((kept || !message.id) && !s.ending && !this.detached) return true;
          message.begun = undefined;
          if (!s.ending && !this.detached) this.refuseUnkept(s, message);
          else await this.save(s);
          return false;
        };
        this.log.debug("the node types a message", {
          sessionId: s.start.sessionId,
          length: text.length,
        });
        if (!(await this.options.tmux.paste(s.name, typed, ready))) return;
        pasted = true;
        await Bun.sleep(150);
        let after = await this.options.tmux.screen(s.name);
        // A busy CLI shows it later: what a long one looks like must be known before its Enter.
        for (let i = 0; i < 30 && mayFold(typed) && !s.ending; i++) {
          const shown = inputText(after);
          if (shown !== undefined) s.boxed = true;
          // With no box, where there was one or soon after the start, it is drawing it.
          if (shown || (shown === undefined && !s.boxed && i >= 5)) break;
          await Bun.sleep(100);
          after = await this.options.tmux.screen(s.name);
        }
        if (s.ending) {
          message.begun = undefined;
          return;
        }
        message.fold = foldOf(after, typed);
        if (!after.length) throw new PaneSilent(false);
        if (parseAsk(after) || (menuOn(after) && !inputShows(after, typed, message.fold))) {
          this.log.warn("a prompt came up while a message was typed; it was not sent", {
            sessionId: s.start.sessionId,
          });
          return this.leave(s, message, "prompt_over_message", halfTyped("A prompt came up"));
        }
        // The next node knows it by this too.
        if (message.fold) await this.save(s);
        // Last before its Enter, which would send whatever is in the input.
        if (await this.changedSince(s, from, typed, message.fold)) return typedOver();
        await this.press(s, "Enter");
        s.entered = true;
        if (!s.submitted) {
          s.typed = { text: typed, fold: message.fold };
          s.last = message;
        }
        s.heldSaid = false;
        done();
        this.save(s);
      });
    return s.typing.catch((error: Error) => {
      this.log.warn("typing failed", { sessionId: s.start.sessionId, error: error.message });
      const untouched = error instanceof PaneSilent ? error.untouched : !pasted;
      if (s.ending) {
        if (untouched) message.begun = undefined;
        return;
      }
      if (untouched) {
        keep();
        this.save(s);
        return;
      }
      // tmux may still type it, so it is not typed twice: the operator sees how it stands.
      return this.leave(s, message, "tmux_silent", halfTyped("tmux stopped answering"));
    });
  }

  /**
   * Whether somebody was in the session since `since`, from the web or at the
   * computer. tmux tells only the second of a local key: one in that same
   * second counts, as it may have come after. For tmux an attach, a focus or a
   * move of the mouse is one too.
   */
  private async touchedSince(s: Live, since: number): Promise<boolean> {
    if ((s.keyAt ?? 0) >= since) return true;
    const local = await this.options.tmux.lastInput(s.name);
    return Math.floor(local / 1000) >= Math.floor(since / 1000);
  }

  /** Whether somebody changed the input since `since`, where the node had just put `text`. */
  private async changedSince(s: Live, since: number, text: string, fold?: string) {
    if (!(await this.touchedSince(s, since))) return false;
    // A key is on the screen a moment after tmux has it.
    await Bun.sleep(100);
    return !inputShows(await this.options.tmux.screen(s.name), text, fold);
  }

  /**
   * Waits out the second of the last local key, so that one after it is told
   * apart, and answers from when to look. With somebody who goes on typing it
   * does not wait for long: the message is then left for them to send.
   */
  private async keysOver(s: Live): Promise<number> {
    for (let tries = 0; ; tries++) {
      const from = Date.now();
      if (tries === 3 || !(await this.touchedSince(s, from))) return from;
      await Bun.sleep(1000 - (Date.now() % 1000));
    }
  }

  /**
   * A message went into the input and no Enter of the node's after it. What
   * shows may be somebody's: it is left to them, and the cloud holds the message
   * again instead of showing it as taken.
   */
  private async leave(s: Live, message: Message, why: string, question: string): Promise<void> {
    const { id, text } = message;
    const shown = inputText(await this.options.tmux.screen(s.name).catch(() => []));
    s.going = s.going.filter((m) => m !== message);
    s.unsent = s.untyped.length > 0;
    s.held = true;
    const at = message.begun ?? Date.now();
    const left = { id, text, at, shown, transcript: s.transcript };
    s.left = [...(s.left ?? []), left].slice(-MAX_LEFT);
    // Told at each welcome, it would be taken for confirmed.
    if (id && s.newest === id) s.newest = s.taken.at(-1);
    this.refuseLeft(s.start.sessionId, left);
    // An Enter of their own went in meanwhile: the session works.
    if (s.submitted) this.save(s);
    else this.state(s, "waiting", why, question);
  }

  private refuseLeft(sessionId: string, { id }: Left): void {
    if (id) this.options.node.sendError({ code: "typed_over", message: TYPED_OVER }, id, sessionId);
  }

  /**
   * Whether the conversation has a message left to somebody in a prompt since,
   * alone or with words of theirs. One whose conversation is not known counts as
   * sent, as nothing is typed twice.
   */
  private async wasSent(left: Left, transcript?: string): Promise<boolean> {
    if (left.cleared) return false;
    const path = left.transcript ?? transcript;
    if (!path) return true;
    return wasPrompted(path, withoutMentions(left.text), left.at, left.shown ?? "").catch(
      // Claude Code makes the file with the first prompt.
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
  }

  /** What was left to somebody in a session that ended: the ids of those sent, and the others. */
  private async sortLeft(left: Left[] = [], transcript?: string) {
    const sent: string[] = [];
    const unsent: Left[] = [];
    for (const one of left)
      if (!(await this.wasSent(one, transcript))) unsent.push(one);
      else if (one.id) sent.push(one.id);
    return { sent, unsent };
  }

  /** Takes one left to somebody as sent by them. */
  private sentLeft(s: Live, left: Left): void {
    s.left = s.left?.filter((m) => m !== left);
    if (left.id) s.taken = [...s.taken, left.id].slice(-MAX_TAKEN);
  }

  /**
   * At the end of a turn, settles what was left to somebody: sent by them, it is
   * confirmed; gone from the input, it is to be typed, by the node when the cloud
   * does not know of it. True while one may still be in the input.
   */
  private async settleLeft(s: Live): Promise<boolean> {
    if (!s.left?.length) return false;
    // Before the conversation: an Enter between the two must not look like a cleared input.
    const screen = await this.options.tmux.screen(s.name).catch(() => []);
    const empty = !menuOn(screen) && inputText(screen) === "";
    const prompted = s.promptedAt;
    for (const left of s.left) {
      const sent = await this.wasSent(left, s.transcript);
      if (!s.left?.includes(left)) continue;
      if (sent) {
        this.sentLeft(s, left);
        if (left.id) this.report(s, left.id);
      } else if (!empty || s.promptedAt !== prompted) continue;
      else if (left.id) left.cleared = true;
      else {
        s.left = s.left.filter((m) => m !== left);
        s.queue.unshift({ text: left.text });
      }
    }
    this.save(s);
    return s.left?.some((m) => !m.cleared) ?? false;
  }

  /**
   * Settles one left to somebody, now that the cloud sends it again. Answers
   * true when it was refused once more, as it may still be in the input.
   */
  private async stillLeft(s: Live, id: string): Promise<boolean> {
    const left = s.left?.find((m) => m.id === id);
    if (!left) return false;
    const input = inputText(await this.options.tmux.screen(s.name).catch(() => []));
    const sent = await this.wasSent(left, s.transcript);
    // Asked twice at once: the first one settled it.
    if (!s.left?.includes(left)) return false;
    if (!sent && !left.cleared && (input || s.state !== "idle")) {
      this.refuseLeft(s.start.sessionId, left);
      s.held = true;
      if (s.state === "idle") this.state(s, "waiting", "typed_over_message", TYPED_OVER);
      return true;
    }
    if (sent) this.sentLeft(s, left);
    else s.left = s.left.filter((m) => m !== left);
    this.save(s);
    return false;
  }

  /** Whether the input holds words of somebody's, which a message would go in with. */
  private async holdsWords(s: Live): Promise<boolean> {
    if (!inputText(await this.options.tmux.screen(s.name))) return false;
    // Before the first prompt it may be something the CLI shows, unless somebody typed.
    // tmux says 0 with nobody there.
    return s.held === true || s.entered === true || (await this.touchedSince(s, 1000));
  }

  /** Its text went into the pane: it is never typed again. */
  /** Says that the session has a message; again at each connection, while it is the newest. */
  private confirm(s: Live, id: string | undefined): void {
    if (!id) return;
    s.newest = id;
    this.report(s, id);
  }

  /** Keeps the file that has the session's hook ask the node before each tool call. */
  private async markNow(s: Live): Promise<void> {
    const path = join(this.options.sessionsDir, s.start.sessionId, NOW);
    const recent = Date.now() - (s.toldAt ?? 0) < SAME_CALLS_MS;
    if (recent || s.queue.some((m) => m.now)) await writePrivateFile(path, "").catch(() => {});
    else await rm(path, { force: true }).catch(() => {});
  }

  /** Why the session's next tool call does not run: what it was written while it worked. */
  private async beforeCall(s: Live): Promise<string | undefined> {
    const waiting = s.queue.filter((m) => m.now);
    if (!waiting.length) {
      if (Date.now() - (s.toldAt ?? 0) < SAME_CALLS_MS) return CALL_HELD;
      await this.markNow(s);
      return;
    }
    s.toldAt = Date.now();
    s.queue = s.queue.filter((m) => !m.now);
    for (const message of waiting) this.typedIn(s, message);
    await this.save(s);
    for (const { id } of waiting) this.confirm(s, id);
    this.clock.after(SAME_CALLS_MS, () => this.markNow(s));
    this.log.info("a tool call was held back for a message", {
      sessionId: s.start.sessionId,
      messages: waiting.length,
    });
    return [TOLD_NOW, ...waiting.map((m) => m.text)].join("\n\n");
  }

  private typedIn(s: Live, message: Message): void {
    s.going = s.going.filter((m) => m !== message);
    if (message.id && !message.again) s.taken = [...s.taken, message.id].slice(-MAX_TAKEN);
    s.unsent = s.untyped.length > 0;
  }

  /**
   * Settles a text the node before this one pasted and may not have sent. Its
   * Enter is pressed only while the input holds exactly that text and nobody was
   * there since; nothing is asked when the conversation already has it as a prompt. Anything else is the operator's to look at: it is never pasted
   * again, and nothing is taken out of the input.
   */
  private async findBegun(s: Live, message: Message, missed = false): Promise<void> {
    const since = message.begun ?? 0;
    const typed = withoutMentions(message.text);
    // Held so, it is not taken for a turn that is over.
    s.unsent = true;
    const end = Date.now() + FIND_MS;
    const over = () => this.detached || s.ending || !s.going.includes(message);
    const look = async (): Promise<"shows" | "sent" | undefined> => {
      const sent =
        s.transcript && (await wasPrompted(s.transcript, typed, since).catch(() => false));
      if (sent || s.submitted) return "sent";
      const screen = await this.options.tmux.screen(s.name);
      if (!screen.length || menuOn(screen) || !inputShows(screen, typed, message.fold))
        return undefined;
      // A prompt its person stopped shows just so as well.
      return (await this.touchedSince(s, since)) ? undefined : "shows";
    };
    let found = await look().catch(() => undefined);
    while (!found && !missed && Date.now() < end && !over()) {
      await Bun.sleep(200);
      found = await look().catch(() => undefined);
    }
    if (over()) return;
    this.log.info("looked for a message the node before this one was typing", {
      sessionId: s.start.sessionId,
      found: found ?? (missed ? "the CLI went on" : "not sure"),
    });
    // The CLI went on since: the text may be one that was sent, and stopped.
    if (found === "shows" && missed)
      return this.leave(s, message, "half_typed", halfTyped("The node stopped"));
    if (found === "shows") {
      const pressed = await this.press(s, "Enter").then(
        () => true,
        () => false,
      );
      if (pressed) {
        s.promptedAt = Date.now();
        s.entered = true;
        s.submitted ??= false;
      } else found = undefined;
    }
    if (!found && !missed && message.id) {
      const screen = await this.options.tmux.screen(s.name).catch(() => []);
      if (inputText(screen) || (await this.touchedSince(s, since)))
        return this.leave(s, message, "half_typed", halfTyped("The node stopped"));
    }
    this.typedIn(s, message);
    if (!found && !missed)
      return this.state(s, "waiting", "half_typed", halfTyped("The node stopped"));
    if (message.id) this.report(s, message.id);
    if (found === "shows" && s.state !== "busy") return this.state(s, "busy", "message_typed");
    this.save(s);
    if (s.state === "idle" && s.queue.length) return this.turnOver(s, s.background, "taken_back");
  }

  /** A message that could not be kept on disk is the cloud's still: it is refused, never typed. */
  private refuseUnkept(s: Live, message: Message): void {
    if (message.refused) return;
    message.refused = true;
    const direct = s.going.includes(message);
    const others = (list: Message[]) => list.filter((m) => m !== message);
    s.going = others(s.going);
    s.untyped = others(s.untyped);
    s.queue = others(s.queue);
    this.options.node.sendError(
      { code: "not_kept", message: NOT_KEPT },
      message.id,
      s.start.sessionId,
    );
    if (!direct) return;
    s.unsent = s.untyped.length > 0;
    // Not idle: the cloud would send it again at once, and again.
    this.state(s, "waiting", "message_not_kept", NOT_KEPT);
    s.unkept = true;
  }

  async send(message: SessionSend): Promise<void> {
    // The next node takes it, when the cloud sends it again.
    if (this.detached) return;
    const { id } = message;
    const s = this.live.get(message.sessionId);
    const pending = () => [...(s ? [...s.going, ...s.untyped, ...s.queue] : [])];
    const holds = () => pending().some((m) => m.id === id) || s?.taken.includes(id ?? "");
    if (s && id && !s.ending && (await this.stillLeft(s, id))) return;
    if (s && id && holds()) {
      await s.saving;
      // Not told yet: its word comes when it is.
      if (s.queue.some((m) => m.id === id && m.now)) return;
      // Once more only its word; its session's end refuses one not typed.
      if (holds() && !(s.ending && pending().some((m) => m.id === id && !m.begun)))
        this.report(s, id);
      return;
    }
    // One that is closing takes nothing more: the cloud opens it again for this message.
    if (!s || s.ending) {
      this.options.node.sendError(
        { code: "unknown_session", message: "No such session on this node." },
        message.id,
        message.sessionId,
      );
      return;
    }
    // A blank message would be an Enter alone at the prompt.
    if (!message.text.trim()) {
      this.options.node.sendError(
        { code: "empty_text", message: "A message to a session needs text." },
        message.id,
        message.sessionId,
      );
      return;
    }
    const taken: Message = { id, text: typedText(message.kind, message.text, message.from) };
    const held = s.queue.reduce((sum, m) => sum + m.text.length, taken.text.length);
    if (s.state === "idle" && s.briefed && s.ready) void this.type(s, taken);
    else if (s.queue.length >= MAX_QUEUE || (s.queued && held > MAX_HELD)) {
      this.log.warn("session queue full; message refused", { sessionId: s.start.sessionId });
      this.options.node.sendError(
        { code: "queue_full", message: "The session already holds the most messages it may." },
        message.id,
        message.sessionId,
      );
      return;
    } else {
      if (message.now && s.state === "busy") taken.now = true;
      s.queue.push(taken);
      this.save(s);
    }
    const { keepOpen, keepOpenUntil } = message;
    if (
      keepOpen !== undefined &&
      (keepOpen !== (s.start.keepOpen ?? false) || keepOpenUntil !== s.start.keepOpenUntil)
    ) {
      s.start = { ...s.start, keepOpen, keepOpenUntil };
      await this.record(s);
    }
    const kept = await s.kept;
    if (message.kind !== "peer" && kept && !s.ending && !taken.refused) {
      const { kind, text, from } = message;
      s.later = withLater(s.later ?? [], { id, at: new Date().toISOString(), kind, from, text });
      await this.record(s);
    }
    // Without an id nothing can be said of it: it stays held while this node lives.
    if (!id || s.ending || taken.refused) return;
    if (!kept) return this.refuseUnkept(s, taken);
    if (taken.now) {
      // Told already, or its turn ended meanwhile and it was typed: that said so.
      if (s.queue.includes(taken)) await this.markNow(s);
      return;
    }
    s.newest = id;
    this.report(s, id);
  }

  /**
   * Cuts what a session is doing, as its person's Esc would, so that what it holds is typed. A
   * prompt that waits is never closed this way: its Esc would be a No.
   */
  private async deliverNow({ id, sessionId, by }: SessionDeliverNow): Promise<void> {
    const refuse = ([code, text]: readonly [string, string]) =>
      this.options.node.sendError({ code, message: text }, id, sessionId);
    const s = this.live.get(sessionId);
    if (!s || s.ending) return refuse(["unknown_session", "No such session on this node."]);
    const why = () =>
      s.state !== "busy" || s.ask || s.unsent
        ? (["not_busy", "The session is not at work: nothing was cut."] as const)
        : s.queue.length
          ? undefined
          : (["nothing_held", "The session holds no message: nothing was cut."] as const);
    // The message it is for may have come just now, and be on its way to the queue.
    for (let tries = 0; tries < 20 && s.state === "busy" && !s.queue.length; tries++)
      await Bun.sleep(100);
    const before = why();
    if (before) return refuse(before);
    const screen = await this.options.tmux.screen(s.name);
    // Its turn may have ended, or a prompt come up, while the node looked.
    const now = menuOn(screen)
      ? (["not_busy", "A menu is open in the session: nothing was cut."] as const)
      : why();
    if (now || this.detached || s.ending) return now && refuse(now);
    this.log.info("a session's turn is cut for a message it holds", { sessionId, by: by.kind });
    s.pressedAt = Date.now();
    s.cutByAgent = by.kind === "agent";
    await this.press(s, "Escape");
  }

  private async hook(
    identity: ProcessIdentity,
    event: HookEvent,
    body: Record<string, unknown>,
  ): Promise<string | undefined> {
    const s = this.sessionOf(identity);
    if (!s || s.ending) return;
    s.heardAt = Date.now();
    if (!s.hooked) {
      s.hooked = true;
      if (!s.briefed) this.save(s);
    }
    if (event === "PostToolUse") {
      const { agentId, folder, worktreeOf, personId } = s.start;
      // The chat asks for a file by its agent alone: one of a person's own session is not told.
      if (personId) return;
      const worktree = worktreeOf ? { folder: canonical(folder), of: worktreeOf } : undefined;
      this.options.touched?.touch(agentId, body, worktree);
      return;
    }
    // A subagent's calls go on: what was written is for the session itself.
    if (event === "NextCall") return body.subagent ? undefined : this.beforeCall(s);
    const notice =
      event === "SessionStart" || event === "UserPromptSubmit"
        ? this.ignoredOf(s).catch(() => undefined)
        : undefined;
    await this.reported(s, event, body);
    return notice;
  }

  /** What the operator accepted counts unless another profile was chosen by name. */
  private accountsFor({ login }: Live): Pick<ProjectAccounts, "has"> | undefined {
    const named = login !== undefined && login.profile !== DEFAULT_PROFILE;
    return named ? undefined : this.options.projectAccounts;
  }

  /** What to tell in a session of its project's settings, once each time they change. */
  private async ignoredOf(s: Live): Promise<string | undefined> {
    const { untrusted: left, trustAnswered: marked } = s;
    const folder = folderOf(s);
    const account = s.account && (await accountNotice(folder, this.accountsFor(s), s.account));
    const told =
      [
        account,
        left && (left.tell || left.noServers) && untrustedNotice(folder, left),
        !left && s.noServers && NO_SERVERS_NOTICE,
        // For a folder they listed or trust, only what goes past it is news.
        marked && (left || marked !== folder) && answeredNotice(folder, marked),
      ]
        .filter(Boolean)
        .join(" ") || undefined;
    if (told === s.accountTold) return;
    if (told) s.accountTold = told;
    else delete s.accountTold;
    return told;
  }

  private async reported(s: Live, event: HookEvent, body: Record<string, unknown>): Promise<void> {
    if (event === "PreToolUse") return this.logBarred(s, body);
    this.log.debug("the CLI reported", {
      sessionId: s.start.sessionId,
      event,
      mode: typeof body.permission_mode === "string" ? body.permission_mode : undefined,
      background: typeof body.background === "number" ? body.background : undefined,
    });
    const transcript = typeof body.transcript_path === "string" ? body.transcript_path : undefined;
    if (transcript && transcript !== s.transcript && (await this.takeTranscript(s, transcript)))
      await this.record(s);
    if (typeof body.permission_mode === "string") this.follow(s, body.permission_mode, "terminal");
    switch (event) {
      case "SessionStart":
        if (body.source === "compact") {
          this.log.info("the CLI compacted a session's conversation", {
            sessionId: s.start.sessionId,
          });
          s.compacted = { at: new Date().toISOString() };
          this.save(s);
          this.report(s);
        }
        if (!s.briefed) {
          await Bun.sleep(800);
          await this.briefWhenReady(s);
        }
        return;
      case "UserPromptSubmit":
        s.promptedAt = Date.now();
        s.entered = true;
        s.submitted = true;
        s.held = false;
        // It may be one that looked cleared, its prompt not written down yet.
        for (const left of s.left ?? []) left.cleared = false;
        s.typed = undefined;
        s.last = undefined;
        s.takenBack = undefined;
        s.background = 0;
        s.ask = undefined;
        s.form = s.forms = undefined;
        s.requests.clear();
        if (s.state !== "busy") this.state(s, "busy", "prompt_submitted");
        return;
      case "PermissionRequest": {
        // An unreadable report still counts as the newest: the one before it binds nothing now.
        const request = requestOf(body);
        s.requests.add(request);
        s.promptAt = Date.now();
        // Its dialog shows next, or a rule answers it and none does.
        this.attend(s, 10_000);
        await this.learnSecrets();
        // The open dialog was read from an older one, and may be this one's.
        if (s.ask?.batched && !(request && bothReads(s.ask.request, request))) {
          const { id, options, parsed, seen, drawnAt = Date.now() } = s.ask;
          const reading = unboundReading(parsed, this.maskOf(s));
          s.ask = { id, options, parsed, seen, reading, drawnAt, toldAt: Date.now() };
          this.state(s, s.state, "prompt_read", questionOf(parsed));
        }
        if (!request) return;
        // Its dialog may already be on screen, read before the hook reached the node.
        if (s.ask && !s.ask.request && this.bind(s, s.ask)) {
          s.askSeenAt = Date.now();
          this.state(s, s.state, "prompt_read", questionOf(s.ask.parsed));
        }
        return;
      }
      case "Elicitation": {
        const form = formOf(body);
        if (form) s.forms = [...(s.forms ?? []), form].slice(-8);
        this.attend(s, 10_000);
        return;
      }
      case "Notification": {
        const text =
          typeof body.message === "string" ? body.message : "The session is waiting for input.";
        // Claude Code also notifies when it is merely idle; that is not a question.
        if (/waiting for your input/i.test(text) && s.state === "idle") return;
        const known = s.state === "waiting" ? s.question : undefined;
        await this.readAsk(s, true);
        // The prompt on screen, or what is already told, says more than that one waits.
        const told =
          (s.ask && questionOf(s.ask.parsed)) ??
          s.form?.request.message ??
          (NOTICE.test(text) ? known : undefined);
        this.state(s, "waiting", "cli_notice", told ?? text);
        return;
      }
      case "Stop": {
        s.interrupted = undefined;
        await this.turnOver(
          s,
          typeof body.background === "number" ? body.background : 0,
          "turn_end",
        );
        return;
      }
      // Claude Code fires it in place of `Stop`.
      case "StopFailure": {
        s.interrupted = failedAt(Date.now(), body.failed);
        this.log.info("the CLI ended a turn by itself", {
          sessionId: s.start.sessionId,
          code: s.interrupted.code,
        });
        await this.turnOver(s, 0, "cli_failed");
        return;
      }
    }
  }

  /** Logs a call the session's guard asked about or denied: its tool and the rule, nothing it was given. */
  private logBarred(s: Live, body: Record<string, unknown>): void {
    const { tool, rule, decision } = body;
    if (typeof tool !== "string" || typeof rule !== "string" || !/^[a-z_]{1,40}$/.test(rule))
      return;
    if (decision !== "ask" && decision !== "deny") return;
    if (rule === "other_server") this.options.mcpReads?.noteAsked(summary(tool));
    const now = Date.now();
    s.barred ??= new Map();
    const key = `${decision} ${rule} ${summary(tool)}`;
    const before = s.barred.get(key);
    if (before && now - before.at < BARRED_MS) {
      before.more++;
      return;
    }
    if (!before && s.barred.size >= MAX_BARRED) {
      for (const [kind, { at }] of s.barred) if (now - at >= BARRED_MS) s.barred.delete(kind);
      if (s.barred.size >= MAX_BARRED) return;
    }
    s.barred.set(key, { at: now, more: 0 });
    this.log.info("the guard held a call back", {
      sessionId: s.start.sessionId,
      tool: summary(tool),
      rule,
      decision,
      ...(before?.more ? { moreBefore: before.more } : {}),
    });
  }

  /** Its turn ended: what waited is typed, one at a time, and with nothing left it is idle. */
  private async turnOver(s: Live, background: number, why: string): Promise<void> {
    s.background = background;
    s.ask = undefined;
    s.form = s.forms = undefined;
    s.requests.clear();
    const prompted = s.promptedAt;
    const still = await this.settleLeft(s);
    // Something went in meanwhile, or another told the same end: the session is theirs.
    if (s.promptedAt !== prompted || s.ending) return;
    if (still) {
      s.held = true;
      return this.state(s, "waiting", "typed_over_message", TYPED_OVER);
    }
    // One that tmux did not take came before those that wait their turn.
    const kept = s.untyped.shift();
    const next = kept ?? s.queue.shift();
    if (next !== undefined) {
      s.interrupted = undefined;
      return this.type(s, next, kept !== undefined);
    }
    this.state(s, "idle", why);
  }

  /**
   * Ends a turn whose end no hook told. Its person stopped it, and the
   * conversation ends in that. Or they did before the answer began: the CLI
   * then takes the prompt back into its input and writes nothing down. Or, with
   * `long`, it has sat at its prompt for a while, whatever the reason.
   */
  private async endUntold(s: Live, wroteAt: number, long: boolean): Promise<void> {
    const prompted = s.promptedAt ?? 0;
    const noted = s.transcript
      ? await interruptedAt(s.transcript).catch(() => undefined)
      : undefined;
    const local = await this.options.tmux.lastInput(s.name);
    const pressed = Math.max(s.pressedAt ?? 0, local);
    if (!(noted !== undefined && noted > prompted) && pressed <= prompted && !long) return;
    const screen = await this.options.tmux.screen(s.name);
    if (!screen.length) s.stillAt = undefined;
    // Something may have come in while the node looked.
    if ((s.state !== "busy" && s.state !== "waiting") || s.ask || s.unsent || s.ending) return;
    if (prompted !== (s.promptedAt ?? 0) || !screen.length || menuOn(screen)) return;
    const input = inputAtRest(screen);
    this.log.debug("the screen stands still", {
      sessionId: s.start.sessionId,
      still: Date.now() - wroteAt,
      input: input === undefined ? "not at its prompt" : input ? "holds text" : "empty",
      noted: noted !== undefined && noted > prompted,
      pressed: pressed > prompted,
    });
    // Words of somebody's are no prompt that was stopped.
    if (s.held && input && s.state === "waiting") return;
    if (Math.max(pressed, s.keyAt ?? 0) <= prompted && this.sendAgain(s, screen)) return;
    let at: number | undefined;
    if (noted !== undefined && noted > prompted) at = noted;
    else if (input && pressed > prompted) {
      at = pressed;
      if (!s.held) s.takenBack = Date.now();
    } else if (!long || input === undefined) return;
    // What it waits on is the operator's, unless only messages wait and nothing is in their way.
    else if (s.state !== "busy" && (input || !(s.queue.length || s.held))) return;
    else if (input && s.submitted === false)
      return this.state(s, "waiting", "message_not_sent", NOT_SENT);
    else if (input) at = wroteAt;
    if (at === undefined && (await this.lostMessage(s, prompted, screen))) return;
    s.interrupted = at === undefined ? undefined : stoppedBy(s, at, local);
    const { by, via, code } = s.interrupted ?? {};
    this.log.info("a turn is over that no hook told the end of; the session is at its prompt", {
      sessionId: s.start.sessionId,
      by,
      via,
      code,
    });
    await this.turnOver(
      s,
      worksBehind(screen) ? 1 : 0,
      at === undefined ? "at_rest" : "interrupted",
    );
  }

  /**
   * A message sent whole of which the CLI shows no sign, though its hooks run: neither its hook
   * nor the conversation, the input or the screen has it. Typed once more, and only while all
   * of that holds and nobody was there since. In doubt it is left alone, and `minded` tells the
   * person: the same work never runs twice. True while the session is not to be taken as idle.
   */
  private async lostMessage(s: Live, prompted: number, screen: string[]): Promise<boolean> {
    const message = s.last;
    if (!s.hooked || s.submitted !== false || !message?.text.trim()) return false;
    const { text, begun } = message;
    const typed = withoutMentions(text);
    const path = s.transcript;
    // `ENOENT`: Claude Code makes the file with the first prompt.
    const written = async () =>
      !path || begun === undefined
        ? undefined
        : wasPrompted(path, typed, begun, message.fold ?? typed).catch(
            (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : undefined),
          );
    const found = await written();
    if (found) return false;
    // Looked at again though the screen stays as it is.
    s.stillAt = undefined;
    const waited = Date.now() - prompted >= (this.options.answerMs ?? TAKEN_MS);
    const squeezed = (words: string) => words.replace(/\s+/g, "");
    const start = squeezed(typed).slice(0, 24);
    const fold = message.fold && squeezed(message.fold);
    const shows = (lines: string[]) => {
      const screen = squeezed(lines.join(""));
      return screen.includes(start) || (!!fold && screen.includes(fold));
    };
    if (!waited || message.again || found === undefined || inputAtRest(screen) !== "") return true;
    if (shows(screen) || (begun !== undefined && (await this.touchedSince(s, begun)))) return true;
    // All of it once more, last thing before: a slow hook may have come in while the node looked.
    const now = await this.options.tmux.screen(s.name);
    if (inputAtRest(now) !== "" || shows(now) || (await written()) !== false) return true;
    if (s.submitted !== false || s.last !== message || s.promptedAt !== prompted) return true;
    if (s.state !== "busy" || s.ask || s.unsent || s.ending) return true;
    this.log.info("a message never reached Claude Code; it is typed once more", {
      sessionId: s.start.sessionId,
    });
    await this.type(s, { ...message, begun: undefined, fold: undefined, again: true });
    return true;
  }

  /**
   * Presses Enter once more for a text the node typed whose Enter was lost:
   * only once, and only while the input shows that text and nothing else.
   */
  private sendAgain(s: Live, screen: string[]): boolean {
    if (s.typed === undefined || !inputShows(screen, s.typed.text, s.typed.fold)) return false;
    s.typed = undefined;
    // Looked at again even if the screen does not change.
    s.stillAt = undefined;
    this.log.info("a message was still in the session's input; its Enter is sent again", {
      sessionId: s.start.sessionId,
    });
    s.typing = this.press(s, "Enter").catch((error: Error) =>
      this.log.warn("typing failed", { sessionId: s.start.sessionId, error: error.message }),
    );
    return true;
  }

  /**
   * Empties the CLI's input of a stopped prompt it took back, which the next
   * one would be added to. One somebody has since gone on with is theirs, and
   * stays. False when it could not be emptied.
   */
  private async clearTakenBack(s: Live): Promise<boolean> {
    const since = s.takenBack;
    s.takenBack = undefined;
    if (since === undefined || (s.keyAt ?? 0) > since) return true;
    if ((await this.options.tmux.lastInput(s.name)) > since) return true;
    if (!inputAtRest(await this.options.tmux.screen(s.name))) return true;
    this.log.info("emptied the input of a prompt that was stopped, for the next one", {
      sessionId: s.start.sessionId,
    });
    await this.press(s, "C-c");
    for (let tries = 0; tries < 10; tries++) {
      await Bun.sleep(100);
      if (inputAtRest(await this.options.tmux.screen(s.name)) === "") return true;
    }
    return false;
  }

  /**
   * Reads the permission dialog on a session's screen into `ask`: a new one gets
   * a new id; one gone clears it. Unless `quiet`, a change is reported at once.
   */
  private async readAsk(s: Live, quiet = false): Promise<void> {
    await this.learnSecrets();
    // Nothing is awaited past here: the screen poll and a hook may read one dialog at once,
    // and it must keep the id the first of them gave it.
    const { ceiling } = await this.options.permissions.get();
    const readAt = Date.now();
    const screen = await this.options.tmux.screen(s.name);
    const parsed = parseAsk(screen);
    s.readAt = readAt;
    if (!parsed && s.ask && outOfView(screen)) {
      // Its operator reads the rest of it: the prompt is still open.
      s.askMissed = 0;
      s.askSeenAt = Date.now();
      this.attend(s, WAITING_MS);
      return;
    }
    if (!s.ask) this.readForm(s, screen, quiet);
    const recent =
      parsed !== undefined &&
      s.answered !== undefined &&
      (s.answering === true || Date.now() - s.answered.at < 3000) &&
      s.requests.same(parsed, s.answered.ask);
    if (!parsed || recent) {
      if (!s.ask) return;
      s.askMissed = (s.askMissed ?? 0) + 1;
      if (s.askMissed < 2) return this.attend(s, 5000);
      s.ask = undefined;
      s.requests.closeBefore(s.askSeenAt ?? Date.now());
      // Answered at the terminal: the CLI has moved on.
      if (!quiet) this.state(s, s.state === "waiting" ? "busy" : s.state, "prompt_gone");
      return;
    }
    s.askMissed = 0;
    const now = Date.now();
    if (s.ask && s.requests.same(parsed, s.ask)) {
      s.askSeenAt = now;
      if (s.ask.request) return;
      // At this size it may show what it could not before.
      if (this.bind(s, s.ask, parsed) && !quiet)
        this.state(s, s.state, "prompt_read", questionOf(parsed));
      return;
    }
    // Another dialog in its place: the one before was on screen until it was last seen.
    if (s.ask) {
      const like = s.ask.seen === s.requests.last && s.ask.parsed.question === parsed.question;
      if (like && now - (s.redrawnAt ?? 0) > MINUTE_MS) {
        s.redrawnAt = now;
        this.log.info("a prompt was drawn otherwise with no new call, and is told as another", {
          sessionId: s.start.sessionId,
          changed: changedShape(parsed, s.ask.parsed),
        });
      }
      s.requests.closeBefore(s.askSeenAt ?? now);
    }
    s.askSeenAt = now;
    const { pressed } = s;
    s.pressed = undefined;
    const back = pressed && s.requests.still(parsed, pressed.ask, pressed.last) && pressed.ask;
    // A switch to a mode past the ceiling is never offered.
    const options = parsed.options.filter((o) => !o.grants || !above(o.grants, ceiling));
    s.ask = {
      // The same prompt, still open: its request was read from its report already.
      ...(back ? { ...back, unclosed: true } : {}),
      id: `ask-${randomBytes(9).toString("base64url")}`,
      options,
      parsed,
      // Only the operator answers it now: an agent's yes rests on a report of its own.
      reading: back
        ? { action: back.reading.action, approvable: false }
        : unboundReading(parsed, this.maskOf(s)),
      seen: s.requests.last,
      drawnAt: now,
      toldAt: now,
    };
    if (!back) this.bind(s, s.ask);
    this.attend(s, WAITING_MS);
    if (!quiet) this.state(s, "waiting", "prompt_read", questionOf(parsed));
  }

  /**
   * Reads the form on a session's screen into `form`: only one the CLI reported, and none
   * when two that wait look the same there. One gone clears it.
   */
  private readForm(s: Live, screen: string[], quiet: boolean): void {
    if (s.filling || (s.form && outOfView(screen))) return;
    const shown = parseForm(screen);
    if (shown && s.form && showsForm(shown, s.form.request)) {
      s.formMissed = 0;
      this.attend(s, WAITING_MS);
      return;
    }
    const fits = shown ? (s.forms ?? []).filter((form) => showsForm(shown, form)) : [];
    if (!shown && s.form) {
      s.formMissed = (s.formMissed ?? 0) + 1;
      if (s.formMissed < 2) {
        this.attend(s, 5000);
        return;
      }
    }
    const [request] = fits;
    const before = s.form;
    if (before) this.formOver(s, before.request);
    s.formMissed = 0;
    s.form =
      request && request !== before?.request
        ? {
            id: `form-${randomBytes(9).toString("base64url")}`,
            request: fits.length > 1 ? { ...request, options: [] } : request,
          }
        : undefined;
    if (s.form) this.attend(s, WAITING_MS);
    if (quiet) return;
    if (s.form) this.state(s, "waiting", "form_read", s.form.request.message);
    // Answered at the terminal: the CLI has moved on.
    else if (before) this.state(s, s.state === "waiting" ? "busy" : s.state, "form_gone");
  }

  private formOver(s: Live, request: FormRequest): void {
    s.form = undefined;
    s.forms = s.forms?.filter((form) => form !== request);
  }

  /**
   * Binds a dialog to the newest request it shows, and reads it from that
   * request; true once bound. A dialog no request matches stays `other`.
   */
  private bind(s: Live, ask: NonNullable<Live["ask"]>, shown = ask.parsed): boolean {
    const mask = this.maskOf(s);
    const folder = folderOf(s);
    const taken = s.requests.take(shown, folder, mask);
    if (!taken) {
      if (s.requests.unclear && !ask.unclear)
        this.log.info("a prompt fits more than one call that waits; it is told without its call", {
          sessionId: s.start.sessionId,
        });
      ask.unclear = s.requests.unclear;
      const why = s.requests.whyNot(shown);
      if (why !== ask.unread)
        this.log.info("a prompt is told without its call", {
          sessionId: s.start.sessionId,
          why,
        });
      ask.unread = why;
      return false;
    }
    const { request } = taken;
    const allowed = (path: string) => this.options.node.allowList.check(path, { git: true }).ok;
    // The guard's own reading, the one the CLI was answered with.
    const asked = s.level
      ? guard({
          level: s.level,
          folder,
          folders: unaskedFolders(s.start.scope, this.options.node.allowList),
          tool: request.tool,
          toolInput: request.input,
          cwd: request.cwd,
          connections: (s.start.connections ?? []).map((c) => c.name),
          // It was asked about, so it may; the node does not wait for a git of its own.
          mayRun: () => true,
        })
      : undefined;
    const { call, withheld } = callOf(request, {
      partly: taken.partly,
      ...(s.level ? { why: { level: s.level, rule: asked?.rule ?? "cli" } } : {}),
      checkout: checkoutOf(request.cwd, allowed),
      mask,
    });
    if (!call) {
      // Nobody answers for the operator what the operator was not shown.
      taken.reading.approvable = false;
      this.log.info("a prompt is told without its call: it may hold a secret, or it is too long", {
        sessionId: s.start.sessionId,
      });
    }
    // Nor on their word, when any of it was left out.
    if (!call || call.cut?.length || withheld) taken.reading.onWord = false;
    Object.assign(ask, taken, { call, withheld, seen: s.requests.last, toldAt: Date.now() });
    return true;
  }

  /**
   * What is told of a prompt whose call is not: why, and what its screen shows,
   * whole or not at all. The session may have drawn it, so nothing rests on it.
   */
  private unreadOf(s: Live, ask: NonNullable<Live["ask"]>) {
    if (ask.withheld) return { unread: ask.withheld };
    const unread = ask.unread ?? "no_report";
    const text = stripControl(ask.parsed.body.join("\n")).trim();
    if (!text) return { unread };
    if (text.length > SHOWN_MAX) return { unread: "too_long" };
    if (this.maskOf(s)(text, "whole") === undefined) return { unread: "secret" };
    return { unread, shown: text };
  }

  private maskOf(s: Live): Mask {
    const tokens = [s.token, ...(s.start.connections ?? []).map((c) => c.token)];
    return masking([...this.ownSecrets, ...this.envSecrets, ...tokens]);
  }

  /** The secrets this node holds, hidden wherever a prompt would show one. */
  private async learnSecrets(): Promise<void> {
    this.ownSecrets = await this.options.secrets.values().catch(() => this.ownSecrets);
  }

  /**
   * The operator's answer to an open permission prompt, whatever the web-typing
   * setting: it only moves the CLI's own selection and presses Enter, never types.
   */
  async answer(m: SessionAnswer): Promise<void> {
    const agent = m.by.kind === "agent";
    const cameAt = Date.now();
    const who = {
      sessionId: m.sessionId,
      askId: m.askId,
      choice: m.choice,
      by: m.by.kind,
      ...(m.by.id ? { byId: m.by.id } : {}),
      ...(m.by.name ? { byName: m.by.name } : {}),
      ...(m.onBehalfOf ? { onBehalfOf: m.onBehalfOf.id ?? m.onBehalfOf.kind } : {}),
      ...(m.basis ? { basis: m.basis.kind, basisRef: m.basis.ref } : {}),
    };
    const refuse = (code: string, message: string, answered?: AskAction) => {
      const open = this.live.get(m.sessionId)?.ask;
      const action = answered ?? (open?.id === m.askId ? open.reading.action : undefined);
      // Kept here too: the cloud is the party whose word is being checked.
      this.log[agent ? "warn" : "info"]("permission prompt answer refused", {
        ...who,
        code,
        ...(action ? { action: action.kind, inScope: action.inScope } : {}),
      });
      this.options.node.sendError({ code, message }, m.id, m.sessionId);
    };
    if (m.by.kind !== "operator" && !(agent && m.onBehalfOf?.kind === "operator" && m.basis))
      return refuse(
        "not_operator",
        "Only the operator, or an agent on the operator's behalf with its basis, answers a session's permission prompt.",
      );
    const s = this.live.get(m.sessionId);
    const ask = s?.ask;
    if (!s || s.ending || !ask || ask.id !== m.askId)
      return refuse("ask_closed", "That permission prompt is no longer open.");
    const option = ask.options.find((o) => o.choice === m.choice);
    const action = ask.reading.action;
    if (!option)
      return refuse("choice_not_offered", "That prompt does not offer this answer.", action);
    let onWord = false;
    if (agent) {
      const level = (await this.options.assistantAnswers?.level()) ?? "deny";
      onWord = level === "chat" && m.basis?.kind === "chat";
      const why = this.agentRefusal(s, ask, m, level, cameAt);
      if (why) return refuse("needs_operator", why, action);
    }
    if (option.grants && above(option.grants, (await this.options.permissions.get()).ceiling))
      return refuse("above_ceiling", `The node's ceiling does not allow "${option.text}".`, action);
    // Taken before any key goes out: a second answer to the same prompt finds it closed.
    if (s.ask !== ask)
      return refuse("ask_closed", "That permission prompt is no longer open.", action);
    s.ask = undefined;
    // One that did not close before keeps its mark, even if no key of this answer goes out.
    s.pressed = ask.unclosed ? { ask, last: ask.seen } : undefined;
    const at = Date.now();
    // Until Enter goes out, what is on screen is this prompt.
    s.answered = { ask, at: Number.POSITIVE_INFINITY };
    s.answering = true;
    // Another may follow it at once, or it may not have been taken.
    this.attend(s, 10_000);
    s.requests.closeBefore(at);
    // One answer at a time, after any typing in progress.
    const chosen = this.choose(s, ask, option.index, {
      agent: agent && m.choice !== "no",
      onWord,
      refuses: m.choice !== "no" ? undefined : agent ? "agent" : "operator",
    });
    s.typing = chosen.then(
      () => undefined,
      () => undefined,
    );
    let unsure = false;
    const taken = await chosen.catch((error: Error) => {
      unsure = error instanceof PaneSilent;
      this.log.warn(
        unsure
          ? "a permission prompt may have been answered: tmux did not say"
          : "could not answer a permission prompt",
        { ...who, option: option.text.slice(0, 200), error: error.message },
      );
      return false;
    });
    s.answering = false;
    s.answeredAt = Date.now();
    if (!taken) {
      s.refused = undefined;
      // Still on screen, it is read again as a new prompt.
      if (s.answered?.ask === ask) s.answered = undefined;
      const unclosed = (s as Live).pressed?.ask === ask;
      // Read at once: it comes again, or it closed since and the CLI has moved on.
      await this.readAsk(s).catch(() => {});
      if ((await this.noPrompt(s)) && !s.ask && !s.ending && s.state === "waiting")
        this.state(s, "busy", "prompt_gone");
      const why = unsure
        ? "tmux did not answer, so the node cannot say whether the prompt took this answer. If it is still open, it comes again."
        : unclosed
          ? "That permission prompt did not close at this answer, which it may still take. If it is still open, it comes again."
          : "That permission prompt is no longer open.";
      return refuse("ask_closed", why, action);
    }
    this.log.info("permission prompt answered", {
      ...who,
      option: option.text.slice(0, 200),
      action: ask.reading.action.kind,
      inScope: ask.reading.action.inScope,
    });
    // The next one may be read already, or the turn over.
    if (!s.ask && s.state === "waiting") this.state(s, "busy", "prompt_answered");
    if (option.grants) this.follow(s, CLI_MODE[option.grants], "answer");
  }

  /** Answers the form a session waits on, as the operator alone may. */
  async answerForm(m: SessionFormAnswer): Promise<void> {
    const who = { sessionId: m.sessionId, formId: m.formId, choice: m.choice, by: m.by.kind };
    const refuse = (code: string, message: string) => {
      this.log.info("form answer refused", { ...who, code });
      this.options.node.sendError({ code, message }, m.id, m.sessionId);
    };
    if (m.by.kind !== "operator")
      return refuse("not_operator", "Only the operator answers a form in a session.");
    const s = this.live.get(m.sessionId);
    const form = s?.form;
    if (!s || s.ending || s.filling || form?.id !== m.formId)
      return refuse("form_closed", "That form is no longer open.");
    if (!form.request.options.includes(m.choice))
      return refuse("choice_not_offered", "That form is answered in the session's terminal.");
    s.filling = true;
    const filled = this.fill(s, form.request, m.choice);
    s.typing = filled.then(
      () => undefined,
      () => undefined,
    );
    const end = await filled.catch((error: Error) => {
      this.log.warn("could not answer a form", { ...who, error: error.message });
      return "unsure" as const;
    });
    s.filling = false;
    if (s.form !== form || s.ending) return;
    if (end === "taken") {
      this.formOver(s, form.request);
      this.log.info("form answered", who);
      if (!s.ask && s.state === "waiting") this.state(s, "busy", "form_answered");
      this.attend(s, 10_000);
      return;
    }
    // A key may still be on its way to it: from here on only the terminal answers it.
    if (end === "unsure") form.request.options = [];
    // As it stands now, under a new id: this answer never counts twice.
    form.id = `form-${randomBytes(9).toString("base64url")}`;
    this.state(s, "waiting", "form_read", form.request.message);
    await this.readAsk(s).catch(() => {});
    refuse(
      end === "unsure" ? "form_unsure" : "form_unread",
      end === "unsure"
        ? "The node cannot say whether the form took this answer. If it is still open, answer it in the session's terminal."
        : "The form did not show what the node expected, so it was not answered.",
    );
  }

  /**
   * Presses a form's keys one at a time, each only once the screen shows what the one before
   * did: Enter goes out with the right button selected on that same form, or not at all.
   */
  private async fill(
    s: Live,
    form: FormRequest,
    choice: SessionFormAnswer["choice"],
  ): Promise<"taken" | "left" | "unsure"> {
    await s.typing.catch(() => {});
    const until = Date.now() + ANSWER_MS;
    const read = async () => parseForm(await this.options.tmux.screen(s.name));
    let shown = await read();
    while (Date.now() < until) {
      const key = shown && showsForm(shown, form) ? formKey(shown, form, choice) : undefined;
      if (!shown || !key) return "left";
      const before = JSON.stringify(shown);
      await this.press(s, key);
      const wait = Date.now() + CLOSE_MS;
      // One read may fall in the middle of a drawing: Enter counts once two of them say so.
      let changed = 0;
      while (changed < (key === "Enter" ? 2 : 1) && Date.now() < wait) {
        await Bun.sleep(60);
        shown = await read();
        changed = JSON.stringify(shown) === before ? 0 : changed + 1;
      }
      if (!changed) return "unsure";
      if (key === "Enter") return "taken";
    }
    return "left";
  }

  /**
   * Why the node leaves an agent's answer to the operator, if it does: the
   * operator has not allowed it here, it would switch the mode, or a `yes` would
   * allow more than the node lets an agent approve (`classifyRequest`), by itself
   * or on a message the operator wrote after the prompt showed. A `no` is taken
   * whatever the action. In a session of no Assistant chain, every answer rests
   * on such a message, at the level `chat` alone.
   */
  private agentRefusal(
    s: Live,
    ask: NonNullable<Live["ask"]>,
    m: SessionAnswer,
    level: AssistantLevel,
    cameAt: number,
  ): string | undefined {
    if (level === "deny")
      return "The operator has not allowed the Assistant to answer permission prompts on this node.";
    const { kind: basis, agoMs, askAgoMs } = m.basis ?? {};
    // By the cloud's clock, which no delay on the way here changes, and by this node's.
    const after =
      basis === "chat" &&
      agoMs !== undefined &&
      askAgoMs !== undefined &&
      agoMs < askAgoMs &&
      cameAt - agoMs > ask.toldAt;
    const others = s.start.chain !== "assistant";
    if (others && level !== "chat")
      return "This session is not in a chain the Assistant started: the operator answers it.";
    if (m.choice === "yes_auto") return "Only the operator switches a session's mode.";
    if (others && !after)
      return "In a session the Assistant did not start, only a message the operator wrote in the chat after this prompt showed answers it.";
    if (m.choice === "no") return undefined;
    if (s.requests.approvable(ask.parsed, ask, folderOf(s))) return undefined;
    if (level === "chat" && s.requests.onWord(ask.parsed, ask, folderOf(s))) {
      if (after) return undefined;
      return "Only a message the operator wrote in the chat after this prompt showed approves it.";
    }
    const { kind, inScope, summary } = ask.reading.action;
    return `The node leaves this to the operator: ${kind}${inScope ? "" : ", outside the session's folder"} (${summary.slice(0, 200)}).`;
  }

  /**
   * Moves the dialog's selection to option `index` and confirms it, while it is
   * still that dialog and, for an agent's yes, one an agent may approve.
   *
   * Another request's dialog may be in its place, with its report still on the
   * way. Only a key at the terminal closes the one before, so after one, after
   * a change of the drawing, and when it does not show whole, it is watched for
   * as long as a report may take.
   */
  private async choose(
    s: Live,
    ask: NonNullable<Live["ask"]>,
    index: number,
    by: { agent: boolean; onWord: boolean; refuses?: "operator" | "agent" | undefined },
  ): Promise<boolean> {
    await s.typing.catch(() => {});
    const from = Date.now();
    let drawn = { parsed: ask.parsed, at: ask.drawnAt };
    let since = s.requests.whole(ask.parsed, ask) ? 0 : from;
    let tried: number | undefined;
    let reads = !ask.unclosed;
    while (Date.now() - from < ANSWER_MS) {
      const shown = parseAsk(await this.options.tmux.screen(s.name));
      if (!shown || !s.requests.same(shown, ask) || shown.selected === undefined) return false;
      // A clock on it is no change: one that runs each second would never be answered.
      if (
        shown.fingerprint !== drawn.parsed.fingerprint &&
        !s.requests.ticked(shown, drawn.parsed, drawn.at)
      )
        since = Date.now();
      drawn = { parsed: shown, at: Date.now() };
      // Read after the screen, so the key that brought this drawing counts. tmux tells the second.
      const key = Math.max(s.keyAt ?? 0, await this.options.tmux.lastInput(s.name)) + 1000;
      const early = Math.max(since, key) + REPORT_MS - Date.now();
      if (early > 0) {
        await Bun.sleep(Math.min(early, 200));
        continue;
      }
      const may =
        !by.agent ||
        s.requests.approvable(shown, ask, folderOf(s)) ||
        (by.onWord && s.requests.onWord(shown, ask, folderOf(s)));
      if (!may) return false;
      // A second Enter behind one still on its way would answer the next prompt. Keys are
      // taken in order: once the selection moves, the one before was taken or lost.
      if (!reads) {
        if (tried === undefined) {
          tried = shown.selected;
          await this.press(s, tried === shown.options[0]?.index ? "Down" : "Up");
        }
        reads = shown.selected !== tried;
        if (!reads) {
          await Bun.sleep(60);
          continue;
        }
      }
      if (shown.selected === index) {
        // The moment it takes to close is not read as a new one.
        if (s.answered?.ask === ask) s.answered.at = Date.now();
        const pressed = { ask, last: s.requests.last };
        s.pressed = pressed;
        // Known before the CLI stops on it, which may be read before the prompt is seen to close.
        if (by.refuses) s.refused = { at: Date.now(), by: by.refuses };
        await this.press(s, "Enter");
        return this.closes(s, pressed);
      }
      await this.press(s, shown.selected < index ? "Down" : "Up");
      await Bun.sleep(60);
    }
    return false;
  }

  /** Whether its screen was read and shows no prompt, not even one scrolled out of view. */
  private async noPrompt(s: Live): Promise<boolean> {
    const screen = await this.options.tmux.screen(s.name).catch((): string[] => []);
    return screen.some((line) => line.trim()) && !parseAsk(screen) && !outOfView(screen);
  }

  /** Whether the prompt Enter was pressed on closes. One that cannot be told from another's did. */
  private async closes(s: Live, pressed: NonNullable<Live["pressed"]>): Promise<boolean> {
    const until = Date.now() + CLOSE_MS;
    while (Date.now() < until) {
      await Bun.sleep(60);
      const shown = parseAsk(await this.options.tmux.screen(s.name));
      if (shown && s.requests.still(shown, pressed.ask, pressed.last)) continue;
      s.pressed = undefined;
      return true;
    }
    return false;
  }

  private noteCeiling(ceiling: PermissionLevel): void {
    if (this.ceilingSeen !== undefined && this.ceilingSeen !== ceiling)
      this.log.warn("the node's permission ceiling changed", {
        from: this.ceilingSeen,
        to: ceiling,
      });
    const told = this.ceilingSeen === ceiling;
    this.ceilingSeen = ceiling;
    if (!told) for (const s of this.live.values()) if (s.ready) this.tellGuard(s);
  }

  /**
   * Its operator switched the mode its CLI is in, by a prompt's answer or in its
   * terminal: the session is at that level from here on, never past the ceiling.
   */
  private follow(s: Live, mode: string, by: "answer" | "terminal"): void {
    const ceiling = this.ceilingSeen;
    const level = s.level && ceiling && switched(s.level, mode, ceiling);
    if (!level || s.ending) return;
    this.log.info("the session's permission level changed", {
      sessionId: s.start.sessionId,
      from: s.level,
      to: level,
      by,
    });
    s.level = level;
    this.record(s);
    this.tellGuard(s);
    this.report(s);
  }

  /** Writes down what the next node takes a session back by. */
  private record(s: Live): Promise<void> {
    const write = () =>
      writePrivateFile(
        join(this.options.sessionsDir, s.start.sessionId, RECORD),
        JSON.stringify({
          start: s.start,
          token: s.token,
          brief: s.brief,
          ...(s.later?.length ? { later: s.later } : {}),
          ...(s.transcript ? { transcript: s.transcript } : {}),
          channel: (s.start.personId && this.peopleChannel ? this.peopleChannel : this.channel)
            .path,
          ...(s.level ? { level: s.level } : {}),
          ...(s.login ? { login: s.login } : {}),
          ...(s.account ? { account: s.account } : {}),
          ...(s.untrusted ? { untrusted: s.untrusted } : {}),
          ...(s.noServers ? { noServers: true } : {}),
          ...(s.sources ? { sources: s.sources } : {}),
          ...(s.brought ? { brought: s.brought } : {}),
          ...((s.opened ?? s.readers) ? { readers: s.opened ?? s.readers } : {}),
          ...(s.trustAnswered ? { trustAnswered: s.trustAnswered } : {}),
          accountId: this.options.accountId,
        } satisfies z.infer<typeof meta>),
      );
    s.saving = s.saving.then(() => (s.ending ? undefined : write())).catch(() => {});
    return s.saving;
  }

  /** The permission modes the installed CLI lists, read once per binary. */
  private async permissionModes(bin: string): Promise<string[]> {
    if (this.modes?.bin !== bin) {
      const run = this.options.exec ?? defaultExec;
      const modes = run([bin, "--help"], {
        timeoutMs: 15_000,
        env: { ...childEnv(this.options.env), NO_COLOR: "1" },
      }).then(
        (r) => permissionModes(r.stdout),
        () => {
          // Read again next time; this start gets only acceptEdits.
          this.modes = undefined;
          return permissionModes("");
        },
      );
      this.modes = { bin, modes };
    }
    return this.modes.modes;
  }

  /** Sessions say which conversation is theirs one at a time, so no two take the same. */
  private claims: Promise<unknown> = Promise.resolve();

  /**
   * Notes the conversation a session's CLI says it is in, which opening it
   * again goes on with: never one that is another session's.
   */
  private takeTranscript(s: Live, path: string): Promise<boolean> {
    const run = this.claims.then(async () => {
      const real = await this.conversationFile(path, s.start.sessionId, s.login);
      if (!real || real === s.transcript) return false;
      // Claude Code begins another one at `/clear`, and so may whatever posts as it.
      if (s.transcript)
        this.log.info("a session went on in another conversation", {
          sessionId: s.start.sessionId,
          from: basename(s.transcript, ".jsonl"),
          to: basename(real, ".jsonl"),
        });
      s.transcript = real;
      return true;
    });
    this.claims = run.catch(() => {});
    return run;
  }

  /**
   * The file of a conversation a session may call its own: one the CLI keeps,
   * and no other session's, neither by its name nor as a second name of its file.
   */
  private async conversationFile(
    path: string,
    sessionId: string,
    login: SessionLogin | undefined,
  ): Promise<string | undefined> {
    const real = this.transcriptIn(path, login);
    if (!real) return undefined;
    const others = (await this.options.closed?.others(sessionId)) ?? [];
    for (const s of this.live.values())
      if (s.start.sessionId !== sessionId && s.transcript) others.push(s.transcript);
    for (const [id, transcript] of this.held) if (id !== sessionId) others.push(transcript);
    const conversation = conversationIn(real);
    let taken = others.some((other) => conversationIn(other) === conversation);
    const file = await stat(real).catch(() => undefined);
    if (!taken && file) {
      const files = await Promise.all(others.map((other) => stat(other).catch(() => undefined)));
      taken = files.some((other) => other?.ino === file.ino && other.dev === file.dev);
    }
    if (!taken) return real;
    this.log.warn("a session named another session's conversation; not taken", { sessionId });
    return undefined;
  }

  /** The file a transcript's path names, links followed; undefined when the CLI does not keep it. */
  private transcriptIn(path: string, login: SessionLogin | undefined): string | undefined {
    const root = tryCanonical(
      login
        ? join(login.configDir, "projects")
        : (this.options.transcriptsRoot ??
            join(claudeConfigDir(childEnv(this.options.env)), "projects")),
    );
    if (login?.apart && root !== join(tryCanonical(login.configDir) ?? "", "projects"))
      return undefined;
    const full = tryCanonical(path);
    return root && full?.endsWith(".jsonl") && within(full, root) ? full : undefined;
  }

  private async replies(s: Live, limit: number): Promise<string[]> {
    // Looked at again: whatever runs in the session can put another file there.
    const file =
      s.transcript && (await this.conversationFile(s.transcript, s.start.sessionId, s.login));
    if (!file || file !== s.transcript) return [];
    return lastReplies(file, limit).catch((error: Error) => {
      this.log.warn("a session's transcript cannot be read", {
        sessionId: s.start.sessionId,
        error: error.message,
      });
      return [];
    });
  }

  async stop(sessionId: string, reason?: SessionStop["reason"]): Promise<void> {
    const s = this.live.get(sessionId);
    if (!s || s.ending) return;
    if (reason === "done" || reason === "idle") {
      const use = await this.inUse(s, JUST_TYPED_MS);
      if (use) {
        this.log.info("session kept open: it is in use", { sessionId, reason, use });
        this.report(s);
        return;
      }
    }
    s.stopRequested = true;
    await this.end(s, "stopped");
  }

  /** The operator typed in the session's live terminal, from the web. */
  typed(sessionId: string, kind: Typed = "keys"): void {
    const s = this.live.get(sessionId);
    if (!s) return;
    s.typedAt = Date.now();
    if (kind === "view") return;
    s.keyAt = s.typedAt;
    // At a prompt anything may be its No.
    if (kind === "stop" || s.ask) {
      s.pressedAt = s.typedAt;
      s.cutByAgent = false;
    }
  }

  /**
   * Whether a session's screen is changing from one permission prompt to
   * another: an answer is going in, or went in, or one came up, less time ago
   * than it takes a person to read it.
   */
  promptMoves(sessionId: string): boolean {
    const s = this.live.get(sessionId);
    if (!s) return false;
    return (
      s.answering === true || Date.now() - Math.max(s.answeredAt ?? 0, s.promptAt ?? 0) < UNREAD_MS
    );
  }

  /**
   * Why a session is not to be closed for lack of use, if it is in use: it
   * works, waits on an answer, holds a message, left work in the background,
   * or the operator typed in it, from the web or at the computer, within `quietMs`.
   */
  private async inUse(s: Live, quietMs: number): Promise<string | undefined> {
    if (s.state !== "idle" || !s.ready || !s.briefed)
      return s.state === "idle" ? "starting" : s.state;
    if (s.ask) return "permission prompt";
    if (s.form) return "a form is open";
    if (s.background) return "background work";
    s.typedAt = Math.max(s.typedAt ?? 0, await this.options.tmux.lastInput(s.name));
    if (Date.now() - s.typedAt < quietMs) return "the operator typed";
    const screen = await this.options.tmux.screen(s.name);
    if (menuOn(screen)) return "a menu is open";
    // Something may have come in while the node looked.
    return s.state !== "idle" || s.queue.length || s.ending ? "a message came in" : undefined;
  }

  /**
   * Closes a session that sat idle past its limit, unless it is in use after all.
   * One kept open gets the longer limit; one in a turn or at a prompt is never idle.
   */
  private async closeIdle(s: Live): Promise<void> {
    const limits = s.start.limits?.idleMinutes;
    if (s.state !== "idle" || limits === null) return;
    const until = s.start.keepOpen ? Date.parse(s.start.keepOpenUntil ?? "") : Number.NaN;
    if (Date.now() < until) return;
    // Past its end it is a session as any other.
    const minutes =
      s.start.keepOpen && Number.isNaN(until)
        ? Math.max(limits ?? IDLE_MINUTES, this.options.keptOpenMinutes ?? KEPT_OPEN_MINUTES)
        : (limits ?? IDLE_MINUTES);
    const limit = minutes * (this.options.minuteMs ?? MINUTE_MS);
    const now = Date.now();
    if (now - Math.max(s.since, s.typedAt ?? 0) < limit || now < (s.lookAgainAt ?? 0)) return;
    const use = await this.inUse(s, limit);
    if (use) {
      s.lookAgainAt = now + limit / 10;
      return;
    }
    this.log.info("session idle past its limit; closing it", {
      sessionId: s.start.sessionId,
      minutes,
      keptOpen: s.start.keepOpen ?? false,
    });
    this.endSoon(s, "idle");
  }

  /** Ends a session without holding up the others' poll for the seconds it takes. */
  private endSoon(s: Live, reason: EndReason, how: Ending = {}): void {
    this.end(s, reason, how).catch((error: Error) =>
      this.log.error("session end failed", {
        sessionId: s.start.sessionId,
        error: error.message,
      }),
    );
  }

  /** Keeps what opening it again needs, once it ended; nothing when the CLI never said. */
  private async keepClosed(
    start: SessionStart,
    transcript: string | undefined,
    login: SessionLogin | undefined,
    accountId = this.options.accountId,
    taken: string[] = [],
  ): Promise<void> {
    if (!transcript) return;
    await this.options.closed
      ?.keep(start.sessionId, {
        accountId,
        agentId: start.agentId,
        folder: tryCanonical(start.folder) ?? start.folder,
        cliSessionId: basename(transcript, ".jsonl"),
        transcript,
        ...(login ? { login } : {}),
        ...(taken.length ? { taken } : {}),
        ...(start.personId ? { personId: start.personId } : {}),
      })
      .catch((error: Error) =>
        this.log.warn("could not keep a closed session's conversation", { error: error.message }),
      );
  }

  /** The CLI conversation of a closed session, when it can go on in this folder. */
  private async conversationOf(
    start: SessionStart,
    folder: string,
  ): Promise<{
    id: string;
    file: string;
    login: SessionLogin | undefined;
    taken: string[] | undefined;
  }> {
    const kept = await this.options.closed?.get(start.sessionId).catch(() => undefined);
    if (kept && kept.personId !== start.personId)
      throw new PeopleError(
        "conversation_of_another",
        "This session was begun by another person, so it does not open for this one.",
      );
    // Made under this Claude Code profile, still there, and still its own.
    const file =
      kept && (await this.conversationFile(kept.transcript, start.sessionId, kept.login));
    const same =
      file &&
      kept.accountId === this.options.accountId &&
      kept.agentId === start.agentId &&
      kept.folder === folder &&
      basename(file, ".jsonl") === kept.cliSessionId &&
      (await Bun.file(file).exists());
    if (!same) throw new ConversationMissing();
    return { id: kept.cliSessionId, file, login: kept.login, taken: kept.taken };
  }

  /**
   * Looks after the sessions while there are any. The sweep asks tmux once for
   * all of them; a session's own screen is read only when it matters (`attend`).
   */
  private watch(): void {
    if (this.alarms.length) return;
    const ms = this.options.pollMs ?? GLANCE_MS;
    this.alarms = [
      this.clock.every(2 * ms, () => this.once("ceiling", () => this.holdCeiling())),
      this.clock.every(5 * ms, () => this.once("sweep", () => this.sweep())),
    ];
    // The pane's shell says when its CLI ended, so the sweep need not be awaited.
    try {
      this.endings = watchFolder(this.endedDir, () => {
        // tmux learns of it a moment after the shell does.
        this.hint ??= this.clock.after(100, () => {
          this.hint = undefined;
          this.once("sweep", () => this.sweep());
        });
      });
      this.endings.on("error", () => this.endings?.close());
    } catch {
      // Too many watches on this computer: the sweep finds it some seconds later.
    }
  }

  /** Nothing runs: nothing is looked at. */
  private rest(): void {
    for (const alarm of this.alarms) alarm.cancel();
    this.alarms = [];
    this.hint?.cancel();
    this.hint = undefined;
    this.glancing?.cancel();
    this.glancing = undefined;
    this.endings?.close();
    this.endings = undefined;
  }

  private readonly going = new Set<string>();

  /** Runs `job` unless its last run still goes on. */
  private once(name: string, job: () => Promise<void>): void {
    if (this.going.has(name)) return;
    this.going.add(name);
    job()
      .catch((error: Error) =>
        this.log.error("session check failed", { name, error: error.message }),
      )
      .finally(() => this.going.delete(name));
  }

  /** The operator's ceiling is the final word for running sessions too. */
  private async holdCeiling(): Promise<void> {
    const { ceiling } = await this.options.permissions.get();
    this.noteCeiling(ceiling);
    for (const s of [...this.live.values()]) {
      if (s.ending || !s.ready || !s.level || !above(s.level, ceiling)) continue;
      this.log.warn("session's permission level is above the node's ceiling; ending it", {
        sessionId: s.start.sessionId,
        permission: s.level,
      });
      this.endSoon(s, "stopped", { revoked: true });
    }
  }

  /** Every session at once: the ended ones, the idle ones, and prompts no hook announced. */
  private async sweep(): Promise<void> {
    // Only those tmux had before it was asked.
    const asked = [...this.live.values()].filter((s) => s.ready && !s.ending);
    const panes = asked.length ? await this.options.tmux.panes() : new Map<string, Pane>();
    // tmux did not answer: that says nothing about the sessions.
    if (!panes) return this.log.warn("tmux did not answer; looking again soon");
    for (const s of asked) {
      if (s.ending) continue;
      const pane = panes.get(s.name);
      if (!pane) this.endSoon(s, "lost");
      else if (pane.dead) this.endSoon(s, "exited", { exitCode: await this.exitCode(s, pane) });
      else await this.lookAt(s, pane);
    }
    if (!this.live.size) this.rest();
  }

  /** Notes a session's first process, here and for the node after this one. */
  private async know(s: Live, pane: Pane | undefined): Promise<void> {
    const [root] = paneRoot(pane);
    if (!root) return;
    s.root = root;
    await keepRoot(join(this.options.sessionsDir, s.start.sessionId), root).catch((error: Error) =>
      this.log.warn("could not write down a session's process", { error: error.message }),
    );
  }

  private async lookAt(s: Live, pane: Pane): Promise<void> {
    if (pane.pid !== undefined && s.root?.pid !== pane.pid) await this.know(s, pane);
    await this.typeHeld(s);
    if (s.unkept && (await this.save(s)) && s.unkept)
      return this.turnOver(s, s.background, "kept_again");
    if (s.state === "idle") return this.closeIdle(s);
    if (s.state !== "busy" && s.state !== "waiting") return;
    const now = Date.now();
    const wroteAt = pane.wroteAt ?? now;
    if (await this.minded(s, wroteAt, now)) return;
    const readAt = s.readAt ?? 0;
    // A prompt no hook announced leaves a working session's screen still; one
    // answered at the terminal changes it. tmux knows the time to the second.
    const unread = wroteAt + 1000 > readAt;
    const pollMs = this.options.pollMs ?? GLANCE_MS;
    const still = now - wroteAt >= 3 * pollMs;
    if ((unread && (still || s.state === "waiting")) || now - readAt >= READ_ANYWAY_MS)
      await this.readAsk(s);
    // One that works writes all the time. Looked at each time it goes still, and once more if it stays so.
    const long = now - wroteAt >= Math.max(1000, 10 * pollMs);
    const look = `${wroteAt}${long ? " long" : ""}`;
    if (!still || s.ask || s.unsent || s.stillAt === look) return;
    // Within the second it last wrote in, it may write again and tmux say the same time.
    if (now >= wroteAt + 1000) s.stillAt = look;
    await this.endUntold(s, wroteAt, long);
  }

  /**
   * Tells the person of a CLI that gives no sign of itself: no hook and nothing drawn, where one
   * that works redraws its clock. It only tells: nothing is typed, pressed or ended. True once told.
   */
  private async minded(s: Live, wroteAt: number, now: number): Promise<boolean> {
    const last = Math.max(wroteAt, s.heardAt ?? 0, s.promptedAt ?? 0, s.keyAt ?? 0);
    if (s.screen?.kind === "no_signal") {
      // tmux tells only the second it wrote in.
      if (last >= s.screen.since + 1000) this.state(s, "busy", "signal_again");
      return false;
    }
    if (s.state !== "busy" || s.ask || s.form || !s.briefed) return false;
    const unanswered = s.hooked === true && s.submitted === false;
    const { answerMs = TAKEN_MS, quietMs = QUIET_MS } = this.options;
    const wait = unanswered ? answerMs : quietMs;
    if (now - last < wait) return false;
    if (await this.touchedSince(s, now - Math.min(wait, TAKEN_MS))) return false;
    const lines = await this.options.tmux.screen(s.name);
    // Something may have come in while the node looked.
    if (!lines.length || s.state !== "busy" || s.ask || s.form || (s.heardAt ?? 0) > last)
      return false;
    // Proven lost, it is typed once more, and there is nothing to tell yet.
    if (unanswered && !s.last?.again && s.last) {
      const sent = s.promptedAt;
      await this.lostMessage(s, sent ?? 0, lines);
      if (s.promptedAt !== sent || s.state !== "busy") return true;
    }
    const { screen, question } = noSignal(last, unanswered);
    s.screen = screen;
    this.state(s, "waiting", "no_signal", question);
    return true;
  }

  /** Types what was kept, one text at a time, once no prompt or menu shows. */
  private async typeHeld(s: Live): Promise<void> {
    if (!s.untyped.length) return;
    if (s.ask) return this.sayHeld(s);
    const screen = await this.options.tmux.screen(s.name);
    if (!screen.length || s.ending) return;
    if (menuOn(screen)) return this.sayHeld(s);
    const text = s.untyped.shift();
    if (text !== undefined) void this.type(s, text, true);
  }

  /** Says once that a message was kept from answering what is on screen. */
  private sayHeld(s: Live): void {
    if (s.heldSaid) return;
    s.heldSaid = true;
    this.log.info("a message waits: a prompt or a menu is on the session's screen", {
      sessionId: s.start.sessionId,
    });
  }

  /** How its CLI ended, as the pane's shell wrote down: tmux may lose it. */
  private async exitCode(s: Live, pane: Pane): Promise<number | undefined> {
    const files = [
      join(this.endedDir, s.start.sessionId),
      // Where a node before this one had it written.
      join(this.options.sessionsDir, s.start.sessionId, "exit-code"),
    ];
    for (const file of files) {
      const text = await Bun.file(file)
        .slice(0, 8)
        .text()
        .catch(() => "");
      const code = Number.parseInt(text, 10);
      if (Number.isFinite(code)) return code;
    }
    return pane.status;
  }

  /** A session's screen matters for now: it is read again and again for `ms`. */
  private attend(s: Live, ms: number): void {
    s.attendUntil = Math.max(s.attendUntil ?? 0, Date.now() + ms);
    if (this.detached) return;
    this.glancing ??= this.clock.every(this.options.pollMs ?? GLANCE_MS, () =>
      this.once("glance", () => this.glance()),
    );
  }

  private async glance(): Promise<void> {
    const now = Date.now();
    const near = [...this.live.values()].filter(
      (s) => s.ready && !s.ending && (s.attendUntil ?? 0) > now,
    );
    if (!near.length) {
      this.glancing?.cancel();
      this.glancing = undefined;
    }
    for (const s of near) {
      if (s.state === "busy" || s.state === "waiting") await this.readAsk(s);
      else if (s.state === "starting") await this.trustFolder(s);
    }
  }

  /**
   * Answers the CLI's trust menu (ADR-0003): for a folder the operator listed or
   * trusts, and for one where nothing of the project's is loaded. Always once it is
   * written down, so that the mark it leaves is never taken for their word. Any other
   * menu is theirs to answer, and no key is pressed in it.
   */
  private async trustFolder(s: Live): Promise<void> {
    const screen = await this.options.tmux.screen(s.name);
    // Its menu starts on "No, exit": confirm only once the selection is on "Yes".
    const key = trustKey(screen);
    if (s.ending || !key) return;
    s.trustLeft = !(await this.mayAnswer(s));
    if (s.trustLeft || s.ending) return;
    // The mark this leaves may be on a whole repository: not while another there is still to be asked.
    if ([...this.live.values()].some((o) => o.asks && !o.menuAt && !o.briefed && !o.ending)) return;
    if (key === "Enter") {
      if (s.trustNoted && s.trustAnswered !== s.trustNoted) {
        s.trustAnswered = s.trustNoted;
        // The next node may be the one that tells it.
        await this.record(s);
      }
      // It may have been answered meanwhile: an Enter now would be for what shows next.
      if (trustKey(await this.options.tmux.screen(s.name)) !== "Enter") return;
      s.menuAt = Date.now();
      this.log.info("answered the folder trust menu", {
        sessionId: s.start.sessionId,
        folder: s.start.folder,
      });
    }
    await this.press(s, key);
  }

  private async mayAnswer(s: Live): Promise<boolean> {
    const folder = folderOf(s);
    const { node, trust } = this.options;
    try {
      const theirs = node.allowList.chosen(folder) || (await trust?.given(folder));
      if (!theirs && !(trust && s.untrusted)) return false;
      if (!trust || s.trustNoted) return true;
      const named = s.login && s.login.profile !== DEFAULT_PROFILE;
      s.trustNoted = await trust.answering(
        folder,
        named && s.login
          ? underConfigDir({ HOME: (this.options.env ?? process.env).HOME }, s.login.configDir)
          : (this.options.env ?? process.env),
      );
      return true;
    } catch (error) {
      this.log.warn("left the folder trust menu to the operator", {
        sessionId: s.start.sessionId,
        error: (error as Error).message,
      });
      return false;
    }
  }

  /** Ends a session once; its CLI and all it started are gone when this settles. */
  private end(s: Live, reason: EndReason, how: Ending = {}): Promise<void> {
    if (s.ending) return Promise.resolve();
    s.ending = true;
    this.supervisor.leave("session", s.start.sessionId);
    const run = this.finish(s, reason, how);
    this.closing.add(run);
    return run.finally(() => this.closing.delete(run));
  }

  private async finish(s: Live, reason: EndReason, how: Ending): Promise<void> {
    const { exitCode } = how;
    const dir = join(this.options.sessionsDir, s.start.sessionId);
    // Its access goes first: what ignores its end could still act for seconds.
    if (s.token) this.options.mcp.revoke(s.token);
    let tail = "";
    if (reason !== "lost") {
      // Its last lines are worth a moment, not the seconds of a tmux that is stuck.
      const lines = (await atMost(1000, this.options.tmux.capture(s.name, TAIL_LINES))) ?? [];
      tail = withoutAccount(lines)
        .join("\n")
        .slice(-(TAIL_CHARS - 400));
    }
    if (reason === "stopped" && !how.revoked) await this.keepReply(s);
    const closed = await this.close(s.start.sessionId, s.name, {
      // At its prompt with nothing open, the CLI may leave as the operator would have it.
      exit: s.state === "idle" && !s.ask && s.briefed && !how.revoked,
      dir,
      ...(how.revoked ? { revoked: true } : {}),
      ...(s.root ? { roots: [s.root] } : {}),
    });
    if (!closed) return;
    this.logLeft(s.start.sessionId, closed, how.revoked === true);
    const { sent, unsent } = await this.sortLeft(s.left, s.transcript);
    const taken = [...s.taken.slice(-MAX_LEFT), ...sent];
    await this.keepClosed(s.start, s.transcript, s.login, undefined, taken);
    await s.dispose?.().catch(() => {});
    // What was being typed is settled by now, unless tmux is stuck.
    await atMost(
      2000,
      s.typing.catch(() => {}),
    );
    await s.saving;
    // Before the cloud hears: it may open the session again at once, in this very folder.
    await this.discard(s.start.sessionId, closed, how.revoked === true);
    await rm(join(this.endedDir, s.start.sessionId), { force: true }).catch(() => {});
    this.live.delete(s.start.sessionId);
    await s.work?.close();
    for (const listener of this.endedListeners) listener(s.start.sessionId);
    this.refuseHeld(s);
    if (!this.options.node.connection.online)
      for (const left of unsent) this.refuseLeft(s.start.sessionId, left);
    // Away from the cloud, the word of the last one typed may have been lost with the link.
    if (s.newest && s.taken.includes(s.newest) && !this.options.node.connection.online)
      this.report(s, s.newest);
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "session.ended",
      sessionId: s.start.sessionId,
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      tail: tail ? markData(tail, "devpit:screen") : "",
    });
    if (!this.live.size) this.rest();
    this.log.info("session ended", { sessionId: s.start.sessionId, reason });
  }

  /**
   * Has a CLI at work write down what it said so far, as its person's Esc does: ended in the
   * middle of a reply it keeps none of it, and the conversation opened again would not know.
   * It is ended whether it did or not.
   */
  private async keepReply(s: Live): Promise<void> {
    if (s.state !== "busy" || s.ask || s.unsent || !s.transcript) return;
    const { transcript } = s;
    const { tmux } = this.options;
    const until = Date.now() + KEEP_REPLY_MS;
    const look = async () =>
      (await atMost(
        Math.max(1, until - Date.now()),
        tmux.screen(s.name).catch(() => []),
      )) ?? [];
    const pressEsc = () =>
      atMost(
        KEEP_REPLY_MS,
        this.press(s, "Escape").catch(() => {}),
      );
    const screen = await look();
    // An Esc in a menu is an answer. A draft or a narrow pane hides that the CLI works: its hooks say so.
    if (!screen.length || menuOn(screen)) return;
    const drafted = inputText(screen);
    const pressed = Date.now();
    await pressEsc();
    let again = false;
    while (Date.now() < until) {
      // It may take a message it held right after: ended at once, that one does not run.
      if (await interruptedSince(transcript, pressed).catch(() => false)) return;
      const now = await look();
      // Stopped before it said anything: the prompt is back in its input, and nothing is written.
      if (drafted === "" && inputAtRest(now)) return;
      // The first one may only have closed a view of its own, or left a mode of its input, which
      // its screen does not always say.
      if (!again && Date.now() - pressed > ESC_AGAIN_MS) {
        again = true;
        if (!menuOn(now)) await pressEsc();
      }
      await Bun.sleep(20);
    }
    this.log.debug("a session ended with no word that its reply was written down", {
      sessionId: s.start.sessionId,
    });
  }

  private readonly endedListeners = new Set<(sessionId: string) => void>();

  /** Calls `listener` when a session ends, for features tied to it (terminal streams). */
  onEnded(listener: (sessionId: string) => void): () => void {
    this.endedListeners.add(listener);
    return () => this.endedListeners.delete(listener);
  }

  /** The live session a process's token was granted for, if any. */
  private sessionOf(identity: ProcessIdentity): Live | undefined {
    return identity.sessionId ? this.live.get(identity.sessionId) : undefined;
  }

  /** The tmux name of a session this node started, if it is running. */
  tmuxName(sessionId: string): string | undefined {
    const s = this.live.get(sessionId);
    return s?.ready && !s.ending ? s.name : undefined;
  }

  private personWork(personId: string, profiles: string[] | undefined): Promise<PersonWork> {
    if (!this.options.people)
      throw new PeopleError("people_not_apart", "This node does not keep people apart.");
    return this.options.people.of(personId, profiles);
  }

  /** Ends every session of a person who left the team, and forgets their conversations. */
  async endPerson(personId: string): Promise<void> {
    this.left.add(personId);
    try {
      await this.restoring;
      if (this.unsettled.size) await this.restore();
      const theirs = [...this.live].filter(([, s]) => s.start.personId === personId);
      await Promise.all(theirs.map(([id]) => this.stop(id)));
      const starts = [...this.starts].flatMap(([run, of]) => (of === personId ? [run] : []));
      await Promise.allSettled([...starts, ...this.closing]);
      await this.options.closed?.forget(personId);
    } finally {
      this.left.delete(personId);
    }
  }

  /** Ends every session as a stop from the web does: its conversation and its files stay. */
  async endAll(): Promise<void> {
    this.revoked = true;
    this.over = true;
    await this.restoring;
    // Those tmux has not told of yet: each is closed until it does.
    if (this.unsettled.size) await this.restore();
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)));
    await Promise.allSettled([...this.starts.keys(), ...this.closing]);
    await this.detach();
  }

  /** Stops watching and serving. The tmux sessions keep running: a restarted node takes them back. */
  async detach(): Promise<void> {
    // Pending brief retries see it and stop: a node that took the sessions back types instead.
    this.detached = true;
    this.retry?.cancel();
    this.unwatchFolders?.();
    this.rest();
    for (const id of this.live.keys()) this.supervisor.leave("session", id);
    // One half closed would be taken back as open.
    await Promise.allSettled(this.closing);
    // Nor is one half typed left for the next node, unless tmux is stuck.
    const typing = [...this.live.values()].map((s) => s.typing.catch(() => {}));
    await atMost(2000, Promise.all(typing));
    await Promise.all([...this.live.values()].map((s) => s.saving));
    for (const s of this.live.values()) this.options.mcp.revoke(s.token);
    this.channel.close();
    this.peopleChannel?.close();
  }
}
