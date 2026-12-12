import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  type AskAction,
  DEVPIT_MCP_NAME,
  type PermissionLevel,
  PROTOCOL_MAJOR,
  permissionLevel,
  type SessionAnswer,
  type SessionSend,
  type SessionStart,
  type SessionStateKind,
  sessionStart as sessionStartSchema,
} from "@devpit/protocol";
import { z } from "zod";
import { canonical, tryCanonical } from "../allowlist.ts";
import { claudeConfigDir } from "../claude/conversations.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { McpCommands } from "../mcp/commands.ts";
import { McpConfigError } from "../mcp/config.ts";
import { markData } from "../mcp/data.ts";
import { prepareMcp } from "../mcp/launch.ts";
import {
  errorOutcome,
  type HookEvent,
  type McpServer,
  type ProcessIdentity,
  textOutcome,
} from "../mcp/server.ts";
import type { DevpitNode } from "../node.ts";
import { inScope, outsideScope } from "../scope.ts";
import type { SecretStore } from "../secrets.ts";
import { childEnv } from "../turns.ts";
import {
  type AskReading,
  classifyRequest,
  PermissionRequests,
  type ToolRequest,
  unboundReading,
} from "./action.ts";
import { type AskOption, type ParsedAsk, parseAsk } from "./ask.ts";
import { briefPrompt, briefText, learnBrief, sessionSystemPrompt } from "./briefs.ts";
import { SessionChannel } from "./channel.ts";
import { GUARDED } from "./guard.ts";
import {
  above,
  CLI_MODE,
  PermissionError,
  type PermissionPolicy,
  permissionModes,
} from "./permissions.ts";
import { type SourceChoice, settingSources } from "./sources.ts";
import { stripControl, typedText } from "./text.ts";
import type { Tmux } from "./tmux.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TAIL_LINES = 60;
const TAIL_CHARS = 16_000;
const TRUST_PROMPT = /trust the files in this folder|one you trust|Do you trust/i;
/** A Claude Code select menu: Enter would choose its highlighted option. */
const MENU = /enter to confirm/i;
/** Messages held for a session that is not idle; past it a send is refused. */
const MAX_QUEUE = 32;
/**
 * Claude Code suggests a next prompt as grey text in an empty input, and an
 * Enter there sends it: in a session anyone drives from afar, a suggestion such
 * as "push the branch" is one stray Enter from running. Off in every session the
 * node launches: the variable outranks the setting (code.claude.com/docs/en/env-vars),
 * and the node's settings, which outrank the operator's, set both.
 */
const NO_SUGGESTION = { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" } as const;

/** A PermissionRequest hook's body as the hook client sent it, if whole. */
function requestOf(body: Record<string, unknown>): ToolRequest | undefined {
  const { tool_name: tool, cwd, tool_input: input } = body;
  if (typeof tool !== "string" || typeof cwd !== "string" || !isAbsolute(cwd)) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const fields = Object.entries(input).filter(
    (e): e is [string, string] => typeof e[1] === "string",
  );
  return { tool, cwd, input: Object.fromEntries(fields) };
}
const savedState = z.object({
  state: z.enum(["starting", "busy", "idle", "waiting", "error"]),
  question: z.string().max(4000).optional(),
  briefed: z.boolean().optional(),
});
/** The session's state as the hook it last fired says, for one the node did not see. */
const HOOK_STATE: Record<string, SessionStateKind> = {
  Stop: "idle",
  Notification: "waiting",
  UserPromptSubmit: "busy",
};

const meta = z.object({
  start: z.unknown(),
  token: z.string(),
  brief: z.string(),
  transcript: z.string().optional(),
  /** The private socket its MCP proxy and hooks reach the node through. */
  channel: z.string().optional(),
  /** The permission level it runs at. */
  level: permissionLevel.optional(),
  /** The account that opened it. */
  accountId: z.string().optional(),
});

type Live = {
  /** The permission level it runs at, once resolved. */
  level?: PermissionLevel;
  /** Undoes what launching it prepared (config, start folder); absent on a restored session. */
  dispose?: () => Promise<void>;
  start: SessionStart;
  name: string;
  token: string;
  brief: string;
  state: SessionStateKind;
  briefed: boolean;
  queue: string[];
  transcript?: string;
  ending: boolean;
  stopRequested: boolean;
  startedAt: number;
  /** The tmux session exists. */
  ready: boolean;
  /** Typing into the pane, one text at a time. */
  typing: Promise<void>;
  /** Writes of its state file, one at a time. */
  saving: Promise<void>;
  /** States reported since this node tracked it. */
  reported?: number;
  /** The permission prompt it waits on, as read from its screen; answered from the web by its id. */
  ask?: {
    id: string;
    fingerprint: string;
    options: AskOption[];
    parsed: ParsedAsk;
    /** Bound to the request the dialog shows; until then it reads as `other`. */
    reading: AskReading;
    bound: boolean;
  };
  /** Permission requests the CLI reported, and which dialog each may be. */
  requests: PermissionRequests;
  /** When the open dialog was last seen on screen. */
  askSeenAt?: number;
  /** The prompt last answered, so the moment it takes to close is not read as a new one. */
  answered?: { fingerprint: string; at: number };
  /** Reads in a row that found no dialog while `ask` was open: one miss may be a redraw. */
  askMissed?: number;
  /** When a startup menu other than the trust menu was first seen. */
  menuSince?: number;
};

export type SessionsOptions = {
  node: DevpitNode;
  mcp: McpServer;
  tmux: Tmux;
  secrets: SecretStore;
  /** The operator's MCP allowances (stdio commands, http origins); without it, those servers are refused. */
  commands?: McpCommands;
  sessionsDir: string;
  accountId: string;
  nodeId: string;
  claudeBin: () => string | undefined;
  /** How a session's hooks call the node: argv of `devpit-node hook`. */
  hookCommand: string[];
  /** The node's stdio MCP proxy (`devpit-node mcp-proxy`), the session's way to the devpit MCP. */
  proxyCommand: string[];
  logger?: Logger;
  env?: Record<string, string | undefined>;
  pollMs?: number;
  /** Paste the brief this long after start when no SessionStart hook came. */
  briefFallbackMs?: number;
  /** The operator's permission levels: a session's default and the ceiling the cloud may ask up to. */
  permissions: PermissionPolicy;
  /** The operator's consent to the Assistant answering prompts for them; without it, never. */
  assistantAnswers?: { allowed(): Promise<boolean> };
  /** Which of the CLI's own settings sessions load; without it, only the operator's (`user`). */
  sources?: { get(): Promise<SourceChoice> };
  /** Runs `claude --help` for the permission modes the CLI offers. */
  exec?: Exec;
  /** Where Claude Code keeps transcripts (its config dir's projects); paths outside it are ignored. */
  transcriptsRoot?: string;
};

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Technical agents' tmux sessions (N3.2–N3.6): start, brief, hooks, stop, end. */
/** The profile goes with project memory: only to a session the node bound to its project. */
function boundToProject(start: SessionStart, identity: ProcessIdentity): boolean {
  return identity.projectId !== undefined && identity.projectId === start.project?.id;
}

export class Sessions {
  private live = new Map<string, Live>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly log: Logger;

  private unwatchFolders: (() => void) | undefined;
  private detached = false;
  private modes?: { bin: string; modes: Promise<string[]> };
  /** The ceiling last read, so a change made while the node runs is logged. */
  private ceilingSeen?: PermissionLevel;
  /** The devpit MCP and hooks for sessions, on a private socket. */
  readonly channel: SessionChannel;

  constructor(private readonly options: SessionsOptions) {
    // Not a session id (those have no dot), so restore never takes it for one.
    this.channel = new SessionChannel(join(options.sessionsDir, ".node.sock"), options.mcp);
    this.log = options.logger ?? silentLogger;
    const { node, mcp } = options;
    // Every change, not only `removed`: an in-process edit has already updated the list.
    this.unwatchFolders = node.onAllowListChange(() => {
      this.endDisallowed().catch(() => {});
    });
    node.on("session.start", (m) => this.start(m));
    node.on("session.stop", (m) => this.stop(m.sessionId));
    node.on("session.send", (m) => this.send(m));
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
    node.on("session.read", async (m) => {
      const s = this.live.get(m.sessionId);
      if (!s?.ready)
        return node.sendError(
          { code: "unknown_session", message: "No such session on this node." },
          m.id,
          m.sessionId,
        );
      const lines = (await this.options.tmux.capture(s.name, m.lines)).map((l) =>
        stripControl(l).slice(0, 4000),
      );
      node.send({
        v: PROTOCOL_MAJOR,
        type: "session.screen",
        ...(m.id ? { re: m.id } : {}),
        sessionId: m.sessionId,
        lines,
      });
    });
    node.count("sessions", () => this.live.size);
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
      return textOutcome(briefText(s.start, s.brief, boundToProject(s.start, identity)), true);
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

  private owned(identity: ProcessIdentity, sessionId: string): Live | undefined {
    const s = this.live.get(sessionId);
    if (!s || identity.category !== "technical" || s.start.agentId !== identity.agentId)
      return undefined;
    return s;
  }

  private state(
    s: Live,
    state: SessionStateKind,
    question?: string,
    error?: { code: string; message: string },
  ): void {
    s.state = state;
    s.reported = (s.reported ?? 0) + 1;
    // Kept for a node restart: an idle session fires no hook to say so again.
    const saved = JSON.stringify({
      state,
      briefed: s.briefed,
      ...(question ? { question: question.slice(0, 4000) } : {}),
    });
    s.saving = s.saving
      .then(() =>
        s.ending
          ? undefined
          : writePrivateFile(
              join(this.options.sessionsDir, s.start.sessionId, "state.json"),
              saved,
            ),
      )
      .catch(() => {});
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "session.state",
      sessionId: s.start.sessionId,
      state,
      ...(question
        ? { question: markData(stripControl(question).slice(0, 3000), "devpit:screen") }
        : {}),
      ...(error ? { error } : {}),
      ...(s.level ? { permission: s.level } : {}),
      ...(s.ask
        ? {
            ask: {
              id: s.ask.id,
              kind: "permission" as const,
              options: s.ask.options.map((o) => o.choice),
              action: s.ask.reading.action,
            },
          }
        : {}),
    });
  }

  private refuse(start: SessionStart, code: string, message: string): void {
    // Local record of what the cloud asked for and was refused; the folder stays on this computer.
    this.log.warn("session refused", {
      code,
      agentId: start.agentId,
      sessionId: start.sessionId,
      folder: start.folder,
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

  /** Restores sessions that outlived a node restart; ends the ones whose tmux session is gone. */
  async restore(): Promise<void> {
    // The allow-list decides which sessions come back: it must be read first.
    await this.options.node.load();
    try {
      await this.channel.open();
    } catch (error) {
      // Sessions cannot run without it; the rest of the node still does.
      this.log.error("cannot open the sessions' private socket; no session runs", {
        error: (error as Error).message,
      });
      return;
    }
    let ids: string[] = [];
    try {
      ids = await readdir(this.options.sessionsDir);
    } catch {
      return;
    }
    const running = new Set(await this.options.tmux.list());
    const { ceiling } = await this.options.permissions.get();
    this.noteCeiling(ceiling);
    for (const id of ids) {
      if (!ID.test(id)) continue;
      const dir = join(this.options.sessionsDir, id);
      const name = `dp-${id}`;
      const data = meta.safeParse(await readJson(join(dir, "meta.json")).catch(() => undefined));
      const start = data.success ? sessionStartSchema.safeParse(data.data.start) : undefined;
      if (!data.success || !start?.success) {
        // What a late hook or state write left behind after its session ended.
        if (!running.has(name)) await rm(dir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      const allowed = this.options.node.allowList.check(start.data.folder).ok;
      // Its MCP proxy and hooks reach only the socket it was started with.
      const reachable = data.data.channel === this.channel.path;
      // One started before levels ran at default.
      const permitted = !above(data.data.level ?? "default", ceiling);
      // Paired again with another account: what the first one opened is not the second's.
      const foreign = (data.data.accountId ?? this.options.accountId) !== this.options.accountId;
      if (foreign) {
        this.log.warn("session was opened by another account; ended", { sessionId: id });
        await this.options.tmux.kill(name);
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      if (!running.has(name) || !allowed || !reachable || !permitted) {
        if (running.has(name)) {
          this.log.warn(
            !allowed
              ? "session folder no longer allowed; ended"
              : !permitted
                ? "session's permission level is above the node's ceiling; ended"
                : "session's devpit MCP channel moved; ended",
            { sessionId: id },
          );
          await this.options.tmux.kill(name);
        }
        this.options.node.send({
          v: PROTOCOL_MAJOR,
          type: "session.ended",
          sessionId: id,
          reason: running.has(name) ? "stopped" : "lost",
          tail: "",
        });
        await rm(join(this.options.sessionsDir, id), { recursive: true, force: true });
        continue;
      }
      const last = await this.lastState(id);
      this.live.set(id, {
        start: start.data,
        name,
        token: data.data.token,
        brief: data.data.brief,
        state: last.state,
        briefed: last.briefed,
        queue: [],
        requests: new PermissionRequests(),
        ...(data.data.transcript ? { transcript: data.data.transcript } : {}),
        // One started before levels ran at default.
        level: data.data.level ?? "default",
        ending: false,
        stopRequested: false,
        startedAt: Date.now(),
        ready: true,
        typing: Promise.resolve(),
        saving: Promise.resolve(),
      });
      // Granted once it is tracked, so no hook it sends is lost; one sent before is kept on disk.
      this.options.mcp.grant(this.identity(start.data), data.data.token);
      const late = await this.missedHook(id);
      const now = late ?? last;
      const live = this.live.get(id) as Live;
      // A hook that came in meanwhile is newer than anything on disk.
      if (!live.reported) this.state(live, now.state, now.question);
      // Held behind a startup menu when the node stopped: the brief still waits to go.
      if (!live.briefed) setTimeout(() => this.briefWhenReady(live).catch(() => {}), 1000).unref();
    }
    this.watch();
  }

  /**
   * Where a taken-back session stands: the last hook that reached no node
   * (the hook client keeps it), else the last state the node reported.
   */
  private async lastState(
    id: string,
  ): Promise<{ state: SessionStateKind; question?: string; briefed: boolean }> {
    const dir = join(this.options.sessionsDir, id);
    const saved = savedState.safeParse(
      await readJson(join(dir, "state.json")).catch(() => undefined),
    );
    // A brief held behind a startup menu has not gone yet; any other session has had it.
    const briefed = !saved.success || saved.data.briefed !== false;
    const missed = await this.missedHook(id);
    if (missed) return { ...missed, briefed };
    if (!saved.success || saved.data.state === "error") return { state: "busy", briefed };
    if (saved.data.state === "starting") return { state: briefed ? "busy" : "starting", briefed };
    return saved.data.question
      ? { state: saved.data.state, question: saved.data.question, briefed }
      : { state: saved.data.state, briefed };
  }

  /** The state the last hook no node took says, once: the file is removed. */
  private async missedHook(
    id: string,
  ): Promise<{ state: SessionStateKind; question?: string } | undefined> {
    const path = join(this.options.sessionsDir, id, "hook-missed.json");
    const missed = await readJson(path).catch(() => undefined);
    if (missed === undefined) return undefined;
    await rm(path, { force: true }).catch(() => {});
    const hook = z
      .object({ event: z.string(), message: z.string().max(4000).optional() })
      .safeParse(missed);
    const state = hook.success ? HOOK_STATE[hook.data.event] : undefined;
    if (!state || !hook.success) return undefined;
    return state === "waiting" && hook.data.message
      ? { state, question: hook.data.message }
      : { state };
  }

  /** Ends the sessions whose folder the operator took off the allow-list. */
  private async endDisallowed(): Promise<void> {
    for (const s of [...this.live.values()]) {
      if (s.ending || this.options.node.allowList.check(s.start.folder).ok) continue;
      this.log.warn("session folder no longer allowed; ending it", {
        sessionId: s.start.sessionId,
      });
      await this.end(s, "stopped");
    }
  }

  private identity(start: SessionStart): ProcessIdentity {
    // A learn session's project and company are the ones its learn target names.
    const learning = start.purpose === "learn" ? start.learn : undefined;
    const named = learning?.project ?? start.project;
    const company = learning?.company ?? start.company;
    // A project's memory only when the session's folder is inside the project's folder.
    const project =
      named && (!named.folder || within(canonical(start.folder), canonical(named.folder)))
        ? named
        : undefined;
    return {
      category: "session",
      accountId: this.options.accountId,
      agentId: start.agentId,
      sessionId: start.sessionId,
      taskId: start.taskId,
      folder: start.folder,
      ...(project ? { projectId: project.id } : {}),
      ...(company ? { companyId: company.id } : {}),
      ...(start.scope ? { scope: start.scope } : {}),
      ...(start.workspace ? { workspaceId: start.workspace.id } : {}),
    };
  }

  async start(start: SessionStart): Promise<void> {
    if (!ID.test(start.sessionId) || !ID.test(start.agentId)) {
      return this.refuse(start, "invalid_id", "Invalid session or agent id.");
    }
    if (this.live.has(start.sessionId))
      return this.refuse(start, "exists", "A session with that id is running.");
    const folder = this.options.node.allowList.check(start.folder);
    if (!folder.ok) return this.refuse(start, "folder_not_allowed", folder.reason);
    if (!inScope(start.scope, folder.path)) {
      const { reason, code } = outsideScope(start.folder);
      return this.refuse(start, code, reason);
    }
    if (this.live.size >= this.options.node.settings.limits.maxSessions) {
      return this.refuse(start, "limit", "The node is running its maximum number of sessions.");
    }
    if (!this.options.node.detection.tmux.installed)
      return this.refuse(start, "tmux_missing", "tmux is not installed on this node.");
    if (start.cli !== "claude")
      return this.refuse(
        start,
        "cli_unsupported",
        `${start.cli} is not supported on this node yet.`,
      );
    const bin = this.options.claudeBin();
    if (!bin)
      return this.refuse(start, "cli_missing", "Claude Code is not installed on this node.");
    if (start.purpose === "task" && !start.brief)
      return this.refuse(start, "no_brief", "A task session needs a brief.");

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
      briefed: false,
      queue: [],
      requests: new PermissionRequests(),
      ending: false,
      stopRequested: false,
      startedAt: Date.now(),
      ready: false,
      typing: Promise.resolve(),
      saving: Promise.resolve(),
    };
    this.live.set(start.sessionId, live);
    let token: string | undefined;
    // An allow-list change can end it while it starts: what it made so far is undone.
    const abandoned = async (tmuxMade: boolean): Promise<boolean> => {
      if (!live.ending) return false;
      if (tmuxMade) await this.options.tmux.kill(name);
      if (token) this.options.mcp.revoke(token);
      await live.dispose?.().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return true;
    };
    try {
      // The level comes first: one the node refuses starts nothing.
      this.noteCeiling((await this.options.permissions.get()).ceiling);
      const level = await this.options.permissions.resolve(
        start.permission,
        await this.permissionModes(bin),
      );
      live.level = level;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.channel.open();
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
        channel: {
          socket: this.channel.path,
          server: (token) => ({
            type: "stdio",
            // Claude Code starts it in the repository; it runs from `/` instead.
            command: "/bin/sh",
            args: ["-c", 'cd / && exec "$0" "$@"', ...proxy],
            env: { DEVPIT_NODE_SOCKET: this.channel.path, DEVPIT_SESSION_TOKEN: token },
          }),
        },
        ...(this.options.commands ? { commands: this.options.commands } : {}),
      });
      token = prepared.token;
      live.token = token;
      live.dispose = prepared.dispose;
      if (await abandoned(false)) return;
      // From `/`, never the repository: a runtime there could load the repository's files.
      const hook = `cd / && ${this.options.hookCommand.map(shellQuote).join(" ")}`;
      const hooks = Object.fromEntries(
        (["SessionStart", "Stop", "Notification", "UserPromptSubmit"] as const).map((event) => [
          event,
          [{ hooks: [{ type: "command", command: `${hook} ${event}`, timeout: 10 }] }],
        ]),
      );
      // The exact call behind each permission prompt: the screen only shows it, and a command can draw on it.
      Object.assign(hooks, {
        PermissionRequest: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: `${hook} PermissionRequest`, timeout: 10 }],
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
                  command: `${hook} PreToolUse ${shellQuote(level)} ${shellQuote(folder.path)}`,
                  timeout: 10,
                },
              ],
            },
          ],
        });
      const sources = (await this.options.sources?.get()) ?? "user";
      const settingsPath = join(dir, "settings.json");
      // Command-line settings outrank the folder's: it cannot turn the node's hooks off.
      await writePrivateFile(
        settingsPath,
        JSON.stringify(
          { disableAllHooks: false, promptSuggestionEnabled: false, env: NO_SUGGESTION, hooks },
          null,
          2,
        ),
      );
      await writePrivateFile(
        join(dir, "meta.json"),
        JSON.stringify({
          start,
          token,
          brief,
          channel: this.channel.path,
          level,
          accountId: this.options.accountId,
        } satisfies z.infer<typeof meta>),
      );
      const command = [
        bin,
        // Added to the CLI's own servers, never written into its config.
        "--mcp-config",
        prepared.configPath,
        // Added to the operator's own settings and hooks.
        "--settings",
        settingsPath,
        // The operator's settings (statusline, plugins, skills, hooks), and with `all`
        // the folder's: the allow-list is the operator's consent to run it as theirs.
        "--setting-sources",
        settingSources(sources),
        "--permission-mode",
        CLI_MODE[level],
        // Only devpit's own tools go unasked; another server's ask the person, as Bash does.
        "--allowedTools",
        `mcp__${DEVPIT_MCP_NAME}`,
        "--append-system-prompt",
        sessionSystemPrompt(start, boundToProject(start, identity)),
        ...(start.model ? ["--model", start.model] : []),
      ];
      // The CLI gets exactly the node's child environment plus the session's own variables.
      const env = {
        ...childEnv(this.options.env),
        ...NO_SUGGESTION,
        DEVPIT_NODE_SOCKET: this.channel.path,
        DEVPIT_SESSION_ID: start.sessionId,
        DEVPIT_SESSION_TOKEN: prepared.token,
        DEVPIT_SESSION_DIR: dir,
      };
      // Values never go on a command line, which other local accounts can read:
      // a private file holds them, and the wrapper loads and removes it.
      const envFile = join(dir, "env.sh");
      await writePrivateFile(
        envFile,
        Object.entries(env)
          .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
          .map(([k, v]) => `export ${k}=${shellQuote(v)}\n`)
          .join(""),
      );
      // tmux can lose a pane's exit status; a fixed wrapper records it. Arguments stay argv, never shell text.
      // `env -i` drops what the long-lived tmux server inherited: the CLI gets env.sh and the terminal type only.
      const exitFile = join(dir, "exit-code");
      const inner =
        '. "$1" || exit 97; rm -f "$1"; shift; "$@"; code=$?; printf %s "$code" > "$0"; exit "$code"';
      const wrapper = [
        "sh",
        "-c",
        `exec env -i TERM="$TERM" /bin/sh -c '${inner}' "$0" "$@"`,
        exitFile,
        envFile,
      ];
      await this.options.tmux.newSession({
        name,
        cwd: folder.path,
        env: {},
        command: [...wrapper, ...command],
      });
      if (await abandoned(true)) return;
      live.ready = true;
      this.state(live, "starting");
      this.log.info("session started", {
        sessionId: start.sessionId,
        agentId: start.agentId,
        folder: folder.path,
        permission: level,
      });
      this.watch();
      setTimeout(
        () => this.briefWhenReady(live).catch(() => {}),
        this.options.briefFallbackMs ?? 20_000,
      ).unref();
    } catch (error) {
      this.live.delete(start.sessionId);
      if (token) this.options.mcp.revoke(token);
      await live.dispose?.().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      const known = error instanceof McpConfigError || error instanceof PermissionError;
      const code = known ? error.code : "start_failed";
      const message = known ? error.message : "The node could not start the session.";
      if (!known) this.log.error("session start failed", { error: (error as Error).message });
      this.refuse(start, code, message);
    }
  }

  /**
   * Types the brief once no menu shows: its Enter would choose the highlighted
   * option of the trust menu or any other startup menu (a project's MCP servers).
   * The node answers only the trust menu; the operator answers the rest in the terminal.
   */
  private async briefWhenReady(s: Live): Promise<void> {
    if (s.briefed || s.ending || this.detached) return;
    const screen = (await this.options.tmux.screen(s.name)).join("\n");
    if (TRUST_PROMPT.test(screen) || MENU.test(screen)) {
      if (!TRUST_PROMPT.test(screen)) {
        s.menuSince ??= Date.now();
        // The cloud shows why the session does not start: the operator answers in the terminal.
        if (s.state === "starting" && Date.now() - s.menuSince >= 3000)
          this.state(s, "waiting", "Claude Code shows a menu in the session's terminal.");
      }
      setTimeout(() => this.briefWhenReady(s).catch(() => {}), 1000).unref();
      return;
    }
    await this.deliverBrief(s);
  }

  private async deliverBrief(s: Live): Promise<void> {
    if (s.briefed) return;
    s.briefed = true;
    await this.type(s, briefPrompt(s.start, s.brief));
  }

  /** Types text into the pane and submits it; the session is busy from the moment it is called. */
  private type(s: Live, text: string): Promise<void> {
    if (s.state !== "busy") this.state(s, "busy");
    s.typing = s.typing.then(async () => {
      // Never an Enter alone: at an empty prompt it would send whatever the CLI suggests.
      if (s.ending || !text.trim()) return;
      await this.options.tmux.paste(s.name, text);
      await Bun.sleep(150);
      await this.options.tmux.keys(s.name, "Enter");
    });
    return s.typing.catch((error: Error) =>
      this.log.warn("typing failed", { error: error.message }),
    );
  }

  async send(message: SessionSend): Promise<void> {
    const s = this.live.get(message.sessionId);
    if (!s) {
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
    const text = typedText(message.kind, message.text, message.from);
    if (s.state === "idle" && s.briefed && s.ready) await this.type(s, text);
    else if (s.queue.length >= MAX_QUEUE) {
      this.log.warn("session queue full; message refused", { sessionId: s.start.sessionId });
      this.options.node.sendError(
        { code: "queue_full", message: "The session already holds the most messages it may." },
        message.id,
        message.sessionId,
      );
    } else s.queue.push(text);
  }

  private async hook(
    identity: ProcessIdentity,
    event: HookEvent,
    body: Record<string, unknown>,
  ): Promise<void> {
    const s = this.sessionOf(identity);
    if (!s || s.ending) return;
    const transcript = typeof body.transcript_path === "string" ? body.transcript_path : undefined;
    if (transcript && transcript !== s.transcript && this.transcriptAllowed(transcript)) {
      s.transcript = transcript;
      await writePrivateFile(
        join(this.options.sessionsDir, s.start.sessionId, "meta.json"),
        JSON.stringify({
          start: s.start,
          token: s.token,
          brief: s.brief,
          transcript,
          channel: this.channel.path,
          ...(s.level ? { level: s.level } : {}),
          accountId: this.options.accountId,
        } satisfies z.infer<typeof meta>),
      ).catch(() => {});
    }
    switch (event) {
      case "SessionStart":
        if (!s.briefed) {
          await Bun.sleep(800);
          await this.briefWhenReady(s);
        }
        return;
      case "UserPromptSubmit":
        s.ask = undefined;
        s.requests.clear();
        if (s.state !== "busy") this.state(s, "busy");
        return;
      case "PermissionRequest": {
        // An unreadable report still counts as the newest: the one before it binds nothing now.
        const request = requestOf(body);
        s.requests.add(request);
        if (!request) return;
        // Its dialog may already be on screen, read before the hook reached the node.
        if (s.ask && !s.ask.bound && this.bind(s, s.ask))
          this.state(s, s.state, s.ask.parsed.question);
        return;
      }
      case "Notification": {
        const text =
          typeof body.message === "string" ? body.message : "The session is waiting for input.";
        // Claude Code also notifies when it is merely idle; that is not a question.
        if (/waiting for your input/i.test(text) && s.state === "idle") return;
        await this.readAsk(s, true);
        this.state(s, "waiting", text);
        return;
      }
      case "Stop": {
        s.ask = undefined;
        s.requests.clear();
        const next = s.queue.shift();
        if (next !== undefined) {
          await this.type(s, next);
          return;
        }
        this.state(s, "idle");
        return;
      }
    }
  }

  /**
   * Reads the permission dialog on a session's screen into `ask`: a new one gets
   * a new id; one gone clears it. Unless `quiet`, a change is reported at once.
   */
  private async readAsk(s: Live, quiet = false): Promise<void> {
    // Nothing is awaited past here: the screen poll and a hook may read one dialog at once,
    // and it must keep the id the first of them gave it.
    const { ceiling } = await this.options.permissions.get();
    const parsed = parseAsk(await this.options.tmux.screen(s.name));
    const recent =
      parsed !== undefined &&
      s.answered?.fingerprint === parsed.fingerprint &&
      Date.now() - s.answered.at < 3000;
    if (!parsed || recent) {
      if (!s.ask) return;
      s.askMissed = (s.askMissed ?? 0) + 1;
      if (s.askMissed < 2) return;
      s.ask = undefined;
      s.requests.closeBefore(s.askSeenAt ?? Date.now());
      // Answered at the terminal: the CLI has moved on.
      if (!quiet) this.state(s, s.state === "waiting" ? "busy" : s.state);
      return;
    }
    s.askMissed = 0;
    const now = Date.now();
    if (s.ask?.fingerprint === parsed.fingerprint) {
      s.askSeenAt = now;
      return;
    }
    // Another dialog in its place: the one before was on screen until it was last seen.
    if (s.ask) s.requests.closeBefore(s.askSeenAt ?? now);
    s.askSeenAt = now;
    // A switch to a mode past the ceiling is never offered.
    const options = parsed.options.filter((o) => !o.grants || !above(o.grants, ceiling));
    s.ask = {
      id: `ask-${randomBytes(9).toString("base64url")}`,
      fingerprint: parsed.fingerprint,
      options,
      parsed,
      reading: unboundReading(parsed),
      bound: false,
    };
    this.bind(s, s.ask);
    if (!quiet) this.state(s, "waiting", parsed.question);
  }

  /**
   * Binds a dialog to the newest request it shows, and reads it from that
   * request; true once bound. A dialog no request matches stays `other`.
   */
  private bind(s: Live, ask: NonNullable<Live["ask"]>): boolean {
    const request = s.requests.take(ask.parsed);
    if (!request) return false;
    ask.reading = classifyRequest(request, tryCanonical(s.start.folder) ?? s.start.folder);
    ask.bound = true;
    return true;
  }

  /**
   * The operator's answer to an open permission prompt, whatever the web-typing
   * setting: it only moves the CLI's own selection and presses Enter, never types.
   */
  async answer(m: SessionAnswer): Promise<void> {
    const agent = m.by.kind === "agent";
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
    if (agent) {
      const why = await this.agentRefusal(s, ask, m);
      if (why) return refuse("needs_operator", why, action);
    }
    if (option.grants && above(option.grants, (await this.options.permissions.get()).ceiling))
      return refuse("above_ceiling", `The node's ceiling does not allow "${option.text}".`, action);
    // Taken before any key goes out: a second answer to the same prompt finds it closed.
    if (s.ask !== ask)
      return refuse("ask_closed", "That permission prompt is no longer open.", action);
    s.ask = undefined;
    s.answered = { fingerprint: ask.fingerprint, at: Date.now() };
    s.requests.closeBefore(Date.now());
    // One answer at a time, after any typing in progress.
    const chosen = this.choose(s, ask.fingerprint, option.index);
    s.typing = chosen.then(
      () => undefined,
      () => undefined,
    );
    if (!(await chosen)) {
      // Still on screen, it is read again as a new prompt.
      s.answered = undefined;
      return refuse("ask_closed", "That permission prompt is no longer open.", action);
    }
    this.log.info("permission prompt answered", {
      ...who,
      option: option.text.slice(0, 200),
      action: ask.reading.action.kind,
      inScope: ask.reading.action.inScope,
    });
    this.state(s, "busy");
  }

  /**
   * Why the node leaves an agent's answer to the operator, if it does: the
   * operator has not allowed it here, the session is not of an Assistant chain,
   * it would switch the mode, or a `yes` would allow more than the node lets an
   * agent approve (`classifyRequest`). A `no` is taken whatever the action.
   */
  private async agentRefusal(
    s: Live,
    ask: NonNullable<Live["ask"]>,
    m: SessionAnswer,
  ): Promise<string | undefined> {
    if (!(await this.options.assistantAnswers?.allowed()))
      return "The operator has not allowed the Assistant to answer permission prompts on this node.";
    if (s.start.chain !== "assistant")
      return "This session is not in a chain the Assistant started: the operator answers it.";
    if (m.choice === "yes_auto") return "Only the operator switches a session's mode.";
    if (m.choice === "no") return undefined;
    if (ask.reading.approvable) return undefined;
    const { kind, inScope, summary } = ask.reading.action;
    return `The node leaves this to the operator: ${kind}${inScope ? "" : ", outside the session's folder"} (${summary.slice(0, 200)}).`;
  }

  /** Moves the dialog's selection to option `index` and confirms it, while it is still that dialog. */
  private async choose(s: Live, fingerprint: string, index: number): Promise<boolean> {
    await s.typing;
    for (let step = 0; step < 8; step++) {
      const shown = parseAsk(await this.options.tmux.screen(s.name));
      if (!shown || shown.fingerprint !== fingerprint || shown.selected === undefined) return false;
      if (shown.selected === index) {
        await this.options.tmux.keys(s.name, "Enter");
        return true;
      }
      await this.options.tmux.keys(s.name, shown.selected < index ? "Down" : "Up");
      await Bun.sleep(60);
    }
    return false;
  }

  private noteCeiling(ceiling: PermissionLevel): void {
    if (this.ceilingSeen !== undefined && this.ceilingSeen !== ceiling)
      this.log.warn("the node's permission ceiling changed", {
        from: this.ceilingSeen,
        to: ceiling,
      });
    this.ceilingSeen = ceiling;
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

  private transcriptAllowed(path: string): boolean {
    const root = resolve(
      this.options.transcriptsRoot ?? join(claudeConfigDir(childEnv(this.options.env)), "projects"),
    );
    const full = resolve(path);
    return full.endsWith(".jsonl") && full.startsWith(root + sep);
  }

  private async replies(s: Live, limit: number): Promise<string[]> {
    if (!s.transcript) return [];
    let text: string;
    try {
      text = await readFile(s.transcript, "utf8");
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const line of text.split("\n").reverse()) {
      if (out.length >= limit) break;
      try {
        const entry = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
        if (entry.type !== "assistant" || !Array.isArray(entry.message?.content)) continue;
        const parts = (entry.message.content as { type?: string; text?: string }[])
          .filter((p) => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text as string);
        if (parts.length) out.push(parts.join("\n").slice(0, 8000));
      } catch {
        // Not a JSON line.
      }
    }
    return out.reverse();
  }

  async stop(sessionId: string): Promise<void> {
    const s = this.live.get(sessionId);
    if (!s) return;
    s.stopRequested = true;
    await this.end(s, "stopped");
  }

  /** Polls each session: a dead pane ends it; the CLI's trust prompt is accepted for an allowed folder. */
  private watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.poll().catch((error: Error) =>
        this.log.error("session poll failed", { error: error.message }),
      );
    }, this.options.pollMs ?? 1000);
  }

  private polling = false;

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.pollOnce();
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(): Promise<void> {
    // The operator's ceiling is the final word for running sessions too.
    const ceiling = this.live.size ? (await this.options.permissions.get()).ceiling : "full";
    if (this.live.size) this.noteCeiling(ceiling);
    for (const s of [...this.live.values()]) {
      if (s.ending || !s.ready) continue;
      if (s.level && above(s.level, ceiling)) {
        this.log.warn("session's permission level is above the node's ceiling; ending it", {
          sessionId: s.start.sessionId,
          permission: s.level,
        });
        await this.end(s, "stopped");
        continue;
      }
      const pane = await this.options.tmux.pane(s.name);
      if (!pane) {
        await this.end(s, "lost");
        continue;
      }
      if (pane.dead) {
        // tmux may report the pane dead a moment before its exit status.
        const recorded = Number.parseInt(
          await readFile(
            join(this.options.sessionsDir, s.start.sessionId, "exit-code"),
            "utf8",
          ).catch(() => ""),
          10,
        );
        await this.end(s, "exited", Number.isFinite(recorded) ? recorded : pane.status);
        continue;
      }
      if (s.state === "busy" || s.state === "waiting") await this.readAsk(s);
      if (s.state === "starting" && Date.now() - s.startedAt < 60_000) {
        const screen = await this.options.tmux.screen(s.name);
        if (TRUST_PROMPT.test(screen.join("\n"))) {
          // The operator allowed this folder on the node: that is the trust the CLI asks for.
          // Its menu starts on "No, exit": confirm only once the selection is on "Yes".
          const selected = screen.findLast((line) => line.includes("\u276f"));
          const yes =
            selected !== undefined && /\byes\b/i.test(selected) && /trust/i.test(selected);
          if (yes)
            this.log.info("answered the folder trust menu for an allowed folder", {
              sessionId: s.start.sessionId,
              folder: s.start.folder,
            });
          await this.options.tmux.keys(s.name, yes ? "Enter" : "Down");
        }
      }
    }
    if (!this.live.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async end(
    s: Live,
    reason: "exited" | "stopped" | "lost",
    exitCode?: number,
  ): Promise<void> {
    if (s.ending) return;
    s.ending = true;
    let tail = "";
    if (reason !== "lost") {
      const lines = await this.options.tmux.capture(s.name, TAIL_LINES);
      tail = stripControl(lines.join("\n")).slice(-(TAIL_CHARS - 400));
    }
    await this.options.tmux.kill(s.name);
    this.options.mcp.revoke(s.token);
    await s.dispose?.().catch(() => {});
    this.live.delete(s.start.sessionId);
    for (const listener of this.endedListeners) listener(s.start.sessionId);
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "session.ended",
      sessionId: s.start.sessionId,
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      tail: tail ? markData(tail, "devpit:screen") : "",
    });
    await rm(join(this.options.sessionsDir, s.start.sessionId), {
      recursive: true,
      force: true,
    }).catch(() => {});
    this.log.info("session ended", { sessionId: s.start.sessionId, reason });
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

  /** Stops watching and serving. The tmux sessions keep running: a restarted node takes them back. */
  async detach(): Promise<void> {
    // Pending brief retries see it and stop: a node that took the sessions back types instead.
    this.detached = true;
    this.unwatchFolders?.();
    for (const s of this.live.values()) this.options.mcp.revoke(s.token);
    this.channel.close();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}
